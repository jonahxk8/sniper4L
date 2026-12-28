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
import { AuthorizationError, BotError } from '../errors.js';
import { badgeName } from '../guildTag.js';
import {
  applyNextIcon, clearAllIconImages, iconConfig, startIconCycler, stopIconCycler, validateInterval,
} from '../iconCycler.js';
import { configContainer, disableContainer, editButton, toggleButton, viewButton } from '../configStyle.js';
import { MessageFlags } from 'discord.js';
import { parsePanelCustomId } from '../panel.js';
import { personalConfig } from '../personalRoles.js';
import { checkWhitelisted } from '../permissions.js';
import { checkGate } from '../capabilities.js';
import { disableVanityRewards, ensurePicLinkPerms, ensureRepRole, reconcileCachedVanityPresences } from '../repRewards.js';
import { colors, makeEmbed } from '../ui.js';
import {
  GUARD_PRESETS, GUARD_SUBTOGGLES, addGuardAllowlistUser, applyGuardPreset,
  endPanic, guardSettings, initializeGuard, isGuardDryRun,
  isPanicActive, panicLockdown, removeGuardAllowlistUser, setGuardSettings,
  setGuardSubEnabled,
} from '../vanityGuard.js';
import { fgSettings, setFgSettings, validTimezone } from '../fgActivity.js';
import { protectedGuardStatus } from '../protectedRoles.js';
import { repThanksPreview, repThanksSettings, setRepThanksSettings } from '../repThanks.js';
import { formatGrace, reppingSettings, setReppingSettings } from '../repping.js';
import { deletedRoleSettings, setDeletedRoleSettings } from '../deletedRoles.js';
import { jarvisSettings, setJarvisSettings } from '../jarvis.js';

export const CATEGORIES = Object.freeze([
  { value: 'tag', label: 'Server Tag', description: 'Tag detection, reward role, logs' },
  { value: 'rep', label: 'FG Roles', description: 'FG roles for tag wearers, leaderboard, board, VCs' },
  { value: 'voice', label: 'Voice Rewards', description: 'Top 10 VC and Vanity VC (separate roles)' },
  { value: 'guard', label: 'Guard', description: 'Audit-log protection and allowlist' },
  { value: 'icon', label: 'Icon Cycler', description: 'Cycle server icon images/GIFs' },
  { value: 'jarvis', label: 'Jarvis', description: 'Ask Jarvis: weather, Wikipedia, todos, reminders' },
  { value: 'logs', label: 'Logs', description: 'Log channel and event categories' },
]);

export const data = new SlashCommandBuilder()
  .setName('config')
  .setDescription('Open the config panel (Tag, FG Roles, Voice, Guard, Icon, Jarvis)');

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
      { name: 'FG Roles', on: Boolean(personal.enabled), subtext: 'Tag wearers make one with ,fg create' },
      { name: 'Voice Rewards', on: Boolean(rep?.top10_daily_enabled || rep?.top10_weekly_enabled || rep?.vanity_vc_enabled), subtext: 'Top 10 VC and Vanity VC are separate roles' },
      { name: 'Guard', on: Boolean(guard?.enabled), subtext: isGuardDryRun(guild.id) ? 'Dry run on' : null },
      { name: 'Icon Cycler', on: Boolean(icon.enabled), subtext: `${listIconImages(guild.id).length} icons saved` },
      { name: 'Jarvis', on: jarvisSettings(guild.id).enabled, subtext: 'Say "rnk ..." — no prefix needed; everyone can use it' },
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
  const thanks = repThanksSettings(guild.id, 'tag');
  const repping = reppingSettings(guild.id);
  const deletedRoles = deletedRoleSettings(guild.id);
  return configContainer({
    title: 'Server Tag', icon: '🏷️',
    description: 'Tag wearers get the reward role and can make an FG role with ,fg create.',
    modules: [
      { name: 'Tag Detection', on: Boolean(config.enabled), subtext: `Tag: ${config.observed_tag ?? 'Unknown'} · Badge: ${badgeName(config.observed_badge_type)}` },
      { name: 'Remove Role on Drop', on: Boolean(config.remove_on_drop) },
      { name: 'Adopt/Drop Logs', on: Boolean(config.log_adopt_drop) },
      { name: 'Tag Thank-You', on: thanks.enabled, subtext: 'Separate thanks + tag-wearer perks when someone wears the tag' },
      { name: 'Tag Thank-You DM', on: thanks.dmEnabled, subtext: 'Also DM the tag thank-you (announcement is the main surface)' },
      { name: 'Tag Show Perks', on: thanks.showPerks, subtext: 'List tag-wearer perks in the thank-you' },
      { name: 'Instant Revoke', on: true, subtext: 'Rep/reward/milestone roles come off the moment repping stops' },
      { name: 'FG Grace', on: repping.fgGraceMinutes > 0, subtext: `FG role drops ${formatGrace(repping.fgGraceMinutes)} after repping stops` },
      { name: 'FG Warning DM', on: repping.fgWarningDmEnabled, subtext: 'DM owner/holders when FG grace starts and expires' },
      { name: 'Revoke DM', on: repping.revokeDmEnabled, subtext: 'DM when rep roles are removed' },
      { name: 'Rep Pic/Link Perms', on: repping.repPicLinkPermsEnabled, subtext: 'Rep role gets Attach Files + Embed Links (pic + link)' },
      { name: 'Deleted Role Cache', on: deletedRoles.enabled, subtext: `Deleted roles kept ${deletedRoles.retentionDays} days; /roles restore brings them back` },
      { name: 'FG Auto-Restore', on: deletedRoles.autoRestoreFg, subtext: 'Re-repping brings a deleted FG role back from cache' },
    ],
    select: { customId: cid(guild.id, userId, 'tag', 'module'), placeholder: 'Edit a module', options: [
      { label: 'Tag Detection', value: 'toggle-system' },
      { label: 'Remove Role on Drop', value: 'toggle-drop' },
      { label: 'Adopt/Drop Logs', value: 'toggle-log' },
      { label: 'Tag Thank-You Message', value: 'message' },
      { label: 'Tag Thank-You', value: 'toggle-thanks' },
      { label: 'Tag Thank-You DM', value: 'toggle-thanks-dm' },
      { label: 'Tag Show Perks', value: 'toggle-thanks-perks' },
      { label: 'Tag Thank-You Cooldown', value: 'thanks-cooldown' },
      { label: 'Preview Tag Thank-You', value: 'thanks-preview' },
      { label: 'FG Grace Hours', value: 'fg-grace' },
      { label: 'FG Warning DM', value: 'toggle-fg-warning' },
      { label: 'Revoke DM', value: 'toggle-revoke-dm' },
      { label: 'Rep Pic/Link Perms', value: 'toggle-rep-pic-link' },
      { label: 'Deleted Role Cache', value: 'toggle-deleted-cache' },
      { label: 'Deleted Role Retention', value: 'deleted-retention' },
      { label: 'FG Auto-Restore', value: 'toggle-fg-auto-restore' },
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
      row(`Tag Thank-You Cooldown: ${thanks.cooldownHours}h`, 'No repeat tag thank-you per member inside this window (0 = off); vanity has its own', editButton(cid(guild.id, userId, 'tag', 'thanks-cooldown'), '✎ Edit')),
      row('Preview Tag Thank-You', 'See the exact tag-wearer embed with your live perks', viewButton(cid(guild.id, userId, 'tag', 'thanks-preview'), 'Preview')),
      row(`FG Grace: ${formatGrace(repping.fgGraceMinutes)}`, 'FG role drops this long after repping stops (warning DM first). Rep/reward/milestone/vanity roles always revoke instantly.', editButton(cid(guild.id, userId, 'tag', 'fg-grace'), '✎ Edit')),
      row(`Deleted Role Cache: ${deletedRoles.enabled ? 'On' : 'Off'} · ${deletedRoles.retentionDays}d`, 'Every deleted role is saved; whitelisted members restore with /roles restore', editButton(cid(guild.id, userId, 'tag', 'deleted-retention'), '✎ Edit')),
    ],
    footer: guild.name, backButton: backBtn(guild, userId, 'tag'),
  });
}

function repView(client, guild, userId) {
  const personal = personalConfig(guild.id);
  const rep = getRepConfig(guild.id);
  const streaks = getGuildSetting(guild.id, 'streaks', {}) ?? {};
  const fg = fgSettings(guild.id);
  return configContainer({
    title: 'FG Roles', icon: '🎭',
    description: 'Tag wearers make their own FG role with ,fg create, customize it, and share it with ,fg share. Activity counts everything human — spam and AFK voice included; only bots and duplicate events are excluded.',
    modules: [
      { name: 'FG Roles', on: Boolean(personal.enabled), subtext: `Max holders: ${personal.max_shares} per role` },
      { name: 'Shared Rep Role', on: Boolean(rep?.rep_role_enabled), subtext: roleMention(guild, rep?.rep_role_id) },
      { name: 'Hoist Allowed', on: Boolean(personal.allow_hoist) },
      { name: 'Mentionable Allowed', on: Boolean(personal.allow_mentionable), subtext: 'Off by default (anti-abuse)' },
      { name: 'Icons Allowed', on: Boolean(personal.allow_icon) },
      { name: 'FG Leaderboard', on: fg.leaderboardEnabled, subtext: `Timezone: ${fg.timezone}` },
      { name: 'VC Perms Qualify', on: fg.vcPermQualifies, subtext: 'Earned Top 10 VC / Vanity VC also unlocks FG roles' },
      { name: 'Leaderboard Board', on: fg.board.enabled, subtext: fg.board.enabled ? `<#${fg.board.channelId}> · ${fg.board.timeframe}d page` : 'Post with /fg board setup' },
      { name: 'FG Voice Channels', on: fg.vc.enabled, subtext: fg.vc.enabled ? 'Top 7 crews, weekly rotation' : 'Enable with /fg vc setup' },
      { name: 'Rep Tiers', on: streaks.tiersEnabled !== false, subtext: 'Bronze / Silver 7d / Gold 30d / Diamond 90d' },
      { name: 'Milestone Roles', on: streaks.milestonesEnabled !== false, subtext: '7 / 30 / 90 days wearing the tag' },
      { name: 'Revoke DM', on: reppingSettings(guild.id).revokeDmEnabled, subtext: 'DM when rep roles are removed; FG gets a 3-hour warning DM' },
    ],
    select: { customId: cid(guild.id, userId, 'rep', 'module'), placeholder: 'Edit a module', options: [
      { label: 'FG Roles', value: 'toggle-enabled' },
      { label: 'Hoist Allowed', value: 'toggle-hoist' },
      { label: 'Mentionable Allowed', value: 'toggle-mentionable' },
      { label: 'Icons Allowed', value: 'toggle-icon' },
      { label: 'FG Leaderboard', value: 'toggle-leaderboard' },
      { label: 'VC Perms Qualify', value: 'toggle-vc-perm' },
      { label: 'Leaderboard Timezone', value: 'timezone' },
      { label: 'Rep Tiers', value: 'toggle-tiers' },
      { label: 'Milestone Roles', value: 'toggle-milestones' },
      { label: 'Revoke DM', value: 'toggle-welcome' },
      { label: 'Max Holders', value: 'max-shares' },
    ] },
    extraRows: [new ActionRowBuilder().addComponents(new RoleSelectMenuBuilder()
      .setCustomId(cid(guild.id, userId, 'rep', 'anchor'))
      .setPlaceholder('FG base role — FG roles sit just below it').setMinValues(0).setMaxValues(1))],
    rows: [
      row(`FG Base Role: ${personal.anchor_role_id ? `<@&${personal.anchor_role_id}>` : 'Below bot role'}`, 'FG roles sit just under the base role and never outrank staff', toggleButton(cid(guild.id, userId, 'rep', 'toggle-enabled'), Boolean(personal.enabled))),
      row(`Max Holders: ${personal.max_shares}`, 'Holders per shared FG role (tier limits also apply)', editButton(cid(guild.id, userId, 'rep', 'max-shares'), '✎ Edit')),
      row(`Leaderboard Timezone: ${fg.timezone}`, 'Day boundaries for 1d/7d/14d/30d pages', editButton(cid(guild.id, userId, 'rep', 'timezone'), '✎ Edit')),
    ],
    footer: guild.name, backButton: backBtn(guild, userId, 'rep'),
  });
}

function voiceView(client, guild, userId) {
  const rep = getRepConfig(guild.id) ?? upsertRepConfig(guild.id, {});
  const thanks = repThanksSettings(guild.id, 'vanity');
  const repping = reppingSettings(guild.id);
  return configContainer({
    title: 'Voice Rewards', icon: '🎙️',
    description: 'Top 10 VC and Vanity VC are two separate roles with separate permissions.',
    modules: [
      { name: 'Daily Top 10', on: Boolean(rep.top10_daily_enabled), subtext: roleMention(guild, rep.top10_role_id) },
      { name: 'Weekly Top 10', on: Boolean(rep.top10_weekly_enabled) },
      { name: 'Vanity VC', on: Boolean(rep.vanity_vc_enabled), subtext: `${roleMention(guild, rep.vanity_vc_role_id)} · code: ${rep.vanity_code ? `/${rep.vanity_code}` : 'not set'}` },
      { name: 'Abuse Guard', on: Boolean(rep.abuse_guard_enabled), subtext: `${rep.abuse_threshold} actions per ${rep.abuse_window_minutes}m` },
      { name: 'Vanity Thank-You', on: thanks.enabled, subtext: 'Separate thanks + voice-perm perks for vanity-status reppers' },
      { name: 'Vanity Thank-You DM', on: thanks.dmEnabled, subtext: `Also DM the vanity thank-you · vanity DMs max 1 per ${repping.vanityDmCapHours}h${repping.vanityDmCapHours ? '' : ' (cap off)'}; offline removal never DMs` },
      { name: 'Vanity Show Perks', on: thanks.showPerks, subtext: 'List vanity perks in the thank-you' },
      { name: 'Remove Vanity When Offline', on: repping.vanityOfflineRemoveEnabled, subtext: `Offline/invisible = not repping; removed after ${repping.vanityOfflineDebounceSeconds}s, restored on return` },
      { name: 'Vanity Pic/Link Perms', on: repping.vanityPicLinkPermsEnabled, subtext: 'Vanity VC role gets Attach Files + Embed Links (pic + link)' },
    ],
    select: { customId: cid(guild.id, userId, 'voice', 'module'), placeholder: 'Edit a module', options: [
      { label: 'Daily Top 10', value: 'toggle-daily' },
      { label: 'Weekly Top 10', value: 'toggle-weekly' },
      { label: 'Vanity VC', value: 'toggle-vanity' },
      { label: 'Abuse Guard', value: 'toggle-abuse' },
      { label: 'Vanity Code', value: 'vanity-code' },
      { label: 'Abuse Threshold/Window', value: 'abuse-settings' },
      { label: 'Vanity Thank-You Message', value: 'vanity-message' },
      { label: 'Vanity Thank-You', value: 'toggle-vanity-thanks' },
      { label: 'Vanity Thank-You DM', value: 'toggle-vanity-thanks-dm' },
      { label: 'Vanity Show Perks', value: 'toggle-vanity-thanks-perks' },
      { label: 'Vanity Thank-You Cooldown', value: 'vanity-thanks-cooldown' },
      { label: 'Preview Vanity Thank-You', value: 'vanity-thanks-preview' },
      { label: 'Remove Vanity When Offline', value: 'toggle-vanity-offline' },
      { label: 'Vanity Offline Debounce', value: 'vanity-offline-debounce' },
      { label: 'Vanity Pic/Link Perms', value: 'toggle-vanity-pic-link' },
      { label: 'Vanity DM Cap', value: 'vanity-dm-cap' },
    ] },
    rows: [
      row('Roles', 'Create or repair Top 10 VC, Vanity VC, and Rep roles', editButton(cid(guild.id, userId, 'voice', 'setup'), 'Create/repair')),
      row(`Vanity Code: ${rep.vanity_code ? `/${rep.vanity_code}` : 'Not set'}`, 'Members put this in their Custom Status', editButton(cid(guild.id, userId, 'voice', 'vanity-code'), '✎ Edit')),
      row(`Vanity Thank-You Cooldown: ${thanks.cooldownHours}h`, 'No repeat vanity thank-you per member inside this window (0 = off); tag has its own', editButton(cid(guild.id, userId, 'voice', 'vanity-thanks-cooldown'), '✎ Edit')),
      row('Preview Vanity Thank-You', 'See the exact vanity embed with your live perks', viewButton(cid(guild.id, userId, 'voice', 'vanity-thanks-preview'), 'Preview')),
      row(`Vanity DM Cap: ${repping.vanityDmCapHours ? `1 per ${repping.vanityDmCapHours}h` : 'Off'}`, 'Max 1 vanity DM per member in this window (revoke + thank-you combined); offline removal never DMs', editButton(cid(guild.id, userId, 'voice', 'vanity-dm-cap'), '✎ Edit')),
      row(`Remove Vanity When Offline: ${repping.vanityOfflineRemoveEnabled ? 'On' : 'Off'} · ${repping.vanityOfflineDebounceSeconds}s debounce`, 'Going offline/invisible removes Vanity VC; coming back online with the vanity in status restores it. Tag/FG roles are never touched by going offline.', editButton(cid(guild.id, userId, 'voice', 'vanity-offline-debounce'), '✎ Edit')),
    ],
    footer: guild.name, backButton: backBtn(guild, userId, 'voice'),
  });
}

function guardView(client, guild, userId) {
  const guard = getGuardConfig(guild.id);
  const settings = guardSettings(guild.id);
  const nameList = (ids) => {
    if (!ids?.length) return 'None';
    const shown = ids.slice(0, 8).map((id) => {
      const m = guild.members.cache.get(id);
      return m ? personLabel(m) : `<@${id}>`;
    }).join(' ');
    return ids.length > 8 ? `${shown} +${ids.length - 8} more` : shown;
  };
  const allowNames = nameList(guard?.allowlist);
  const trustedNames = nameList(settings.trustedBots);
  const protectedStatus = protectedGuardStatus(guild);
  const protectedNames = protectedStatus.protectedRoles.length
    ? protectedStatus.protectedRoles.slice(0, 8)
      .map((role) => (role.exists ? `<@&${role.id}>` : `\`${role.id}\``)).join(' ')
      + (protectedStatus.protectedRoles.length > 8
        ? ` +${protectedStatus.protectedRoles.length - 8} more` : '')
    : 'None yet — /protect @role (prefix ,guard @role)';
  const staffNames = protectedStatus.staffAdminRoles.length
    ? protectedStatus.staffAdminRoles.slice(0, 8)
      .map((id) => (guild.roles.cache.has(id) ? `<@&${id}>` : `\`${id}\``)).join(' ')
    : 'None — pick below';
  return configContainer({
    title: 'Antinuke', icon: '🛡️',
    description: 'Whitelist = server owner + configured bot owner + staff admins + allowlisted members + trusted roles. Staff admins have full bot admin like the owner. Whitelisted members can use admin commands, change guarded settings, and assign protected roles; trusted bots may also change guarded settings. Discord Administrator / Manage Server alone grants nothing. Other changes and protected-role grants — including unverified ones — are reverted. The bot never reverts its own actions.',
    modules: [
      { name: 'Guard', on: Boolean(guard?.enabled), subtext: `${guard?.channel_snapshot?.channels?.length ?? 0} channels, ${guard?.snapshot?.roles?.length ?? 0} roles in baseline` },
      ...GUARD_MODULES.map((m) => ({ name: m.label, on: guardModuleOn(guild.id, m.value) })),
      { name: 'Preset', on: true, subtext: `Current: ${settings.preset[0].toUpperCase()}${settings.preset.slice(1)}` },
      { name: 'Exemptions', on: true, subtext: `${settings.ignoredChannels.length} channels, ${settings.ignoredCategories.length} categories, ${settings.ignoredRoles.length} roles ignored · ${settings.trustedRoles.length} trusted roles` },
      { name: 'Protected Roles', on: protectedStatus.protectedRoles.length > 0, subtext: protectedNames },
      { name: 'Blacklist', on: protectedStatus.blacklistCount > 0, subtext: `${protectedStatus.blacklistCount} entries · /blacklist list` },
      { name: 'Staff Admin Roles', on: protectedStatus.staffAdminRoles.length > 0, subtext: `${staffNames} · full bot admin, bypass both guard layers` },
      { name: 'Repeat Offenders', on: protectedStatus.repeatOffenders.length > 0, subtext: protectedStatus.repeatOffenders.length ? `${protectedStatus.repeatOffenders.length} member(s) at 3+ unauthorized assignments · /guard status` : 'None at 3+ unauthorized assignments' },
      ...(protectedStatus.hierarchyWarnings.length
        ? [{ name: 'Hierarchy Warnings', on: false, subtext: protectedStatus.hierarchyWarnings.join(' ') }]
        : []),
      { name: 'Log Unguarded Actions', on: settings.logUnguarded, subtext: 'Quiet DB-only log entries for unguarded actions' },
      { name: 'Dry Run', on: isGuardDryRun(guild.id), subtext: 'Logs what would be reverted, changes nothing' },
      { name: 'Panic Lockdown', on: isPanicActive(guild.id), subtext: 'Allowlist/trusted bots suspended; baseline restored' },
    ],
    select: { customId: cid(guild.id, userId, 'guard', 'module'), placeholder: 'Edit a module', options: [
      { label: 'Preset: Light', value: 'preset-light' },
      { label: 'Preset: Standard', value: 'preset-standard' },
      { label: 'Preset: Strict', value: 'preset-strict' },
      ...GUARD_MODULES.map((m) => ({ label: m.label, value: `module-${m.value}` })),
      ...Object.keys(GUARD_SUBTOGGLES).map((mod) => ({
        label: `${GUARD_MODULES.find((m) => m.value === mod)?.label ?? mod} details`,
        value: `subview-${mod}`,
      })),
      { label: 'Exemptions / Trusted Roles', value: 'exemptions' },
      { label: 'Log Unguarded Actions', value: 'toggle-log-unguarded' },
      { label: 'Dry Run', value: 'toggle-dry' },
    ] },
    extraRows: [
      new ActionRowBuilder().addComponents(new UserSelectMenuBuilder()
        .setCustomId(cid(guild.id, userId, 'guard', 'allow-add'))
        .setPlaceholder('Add a member to the allowlist').setMinValues(1).setMaxValues(1)),
      new ActionRowBuilder().addComponents(new UserSelectMenuBuilder()
        .setCustomId(cid(guild.id, userId, 'guard', 'allow-remove'))
        .setPlaceholder('Remove a member from the allowlist').setMinValues(1).setMaxValues(1)),
      new ActionRowBuilder().addComponents(new RoleSelectMenuBuilder()
        .setCustomId(cid(guild.id, userId, 'guard', 'staff-admin-roles'))
        .setPlaceholder('Pick staff admin roles (full bot admin)')
        .setMinValues(0).setMaxValues(25)),
    ],
    rows: [
      row(`Whitelist: ${settings.trustedBots?.length ?? 0} bots, ${guard?.allowlist?.length ?? 0} members`,
        `Members: ${allowNames}\nBots: ${trustedNames}`,
        editButton(cid(guild.id, userId, 'guard', 'trusted-add'), '✎ Add bot')),
      row(`Preset: ${settings.preset[0].toUpperCase()}${settings.preset.slice(1)}`,
        'Light: name/vanity/dangerous + deletes · Standard: most things · Strict: everything',
        editButton(cid(guild.id, userId, 'guard', 'preset-standard'), 'Standard')),
      row(`Exemptions: ${settings.ignoredChannels.length + settings.ignoredCategories.length + settings.ignoredRoles.length} ignored, ${settings.trustedRoles.length} trusted roles`,
        'Ignored channels/categories/roles are not guarded; trusted roles count as allowlisted',
        viewButton(cid(guild.id, userId, 'guard', 'exemptions'), 'View')),
      row('Baseline', guard?.enabled ? 'Refresh to accept current settings as the new baseline' : 'Save current settings and enable the guard',
        editButton(cid(guild.id, userId, 'guard', 'setup'), guard?.enabled ? 'Refresh' : 'Set up')),
      row('Panic Lockdown', isPanicActive(guild.id) ? 'Active — tap to end' : 'Restore baseline now and suspend allowlist/trusted bots/staff admins for 60 minutes',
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

function guardSubView(client, guild, userId, mod) {
  const settings = guardSettings(guild.id);
  const label = GUARD_MODULES.find((m) => m.value === mod)?.label ?? mod;
  const subs = GUARD_SUBTOGGLES[mod] ?? [];
  return configContainer({
    title: `Antinuke — ${label}`, icon: '🛡️',
    description: `Choose exactly which ${label.toLowerCase()} actions are guarded. Unguarded actions are never reverted and never DM anyone.`,
    modules: [
      { name: label, on: settings.modules[mod] !== false },
      ...subs.map((sub) => ({ name: sub.label, on: settings.sub[mod]?.[sub.value] !== false })),
    ],
    select: { customId: cid(guild.id, userId, `guard-${mod}`, 'module'), placeholder: 'Edit a module',
      options: subs.map((sub) => ({ label: sub.label, value: `sub-${sub.value}` })) },
    rows: subs.map((sub) => row(sub.label,
      settings.sub[mod]?.[sub.value] !== false ? 'Guarded' : 'Not guarded',
      toggleButton(cid(guild.id, userId, `guard-${mod}`, `sub-${sub.value}`),
        settings.sub[mod]?.[sub.value] !== false))),
    footer: guild.name,
    backButton: editButton(cid(guild.id, userId, `guard-${mod}`, 'back-guard'), 'Back'),
  });
}

function guardExemptView(client, guild, userId) {
  const settings = guardSettings(guild.id);
  const mentionList = (ids, cache, format) => {
    if (!ids.length) return 'None';
    const shown = ids.slice(0, 8)
      .map((id) => cache.has(id) ? format(id) : `\`${id}\``).join(' ');
    return ids.length > 8 ? `${shown} +${ids.length - 8} more` : shown;
  };
  const channelNames = (ids) => mentionList(ids, guild.channels.cache, (id) => `<#${id}>`);
  const roleNames = (ids) => mentionList(ids, guild.roles.cache, (id) => `<@&${id}>`);
  const picker = (action, placeholder, Builder, types = null) => {
    const menu = new Builder().setCustomId(cid(guild.id, userId, 'guard-exempt', action))
      .setPlaceholder(placeholder).setMinValues(0).setMaxValues(25);
    if (types) menu.addChannelTypes(...types);
    return new ActionRowBuilder().addComponents(menu);
  };
  return configContainer({
    title: 'Antinuke — Exemptions', icon: '🛡️',
    description: 'Ignored channels, categories, and roles are not guarded (e.g. ignore your ticket category so ticket channels are never reverted). Anyone with a trusted role counts as allowlisted. Pickers replace the whole list.',
    modules: [
      { name: 'Ignored Channels', on: settings.ignoredChannels.length > 0, subtext: `${settings.ignoredChannels.length} ignored` },
      { name: 'Ignored Categories', on: settings.ignoredCategories.length > 0, subtext: `${settings.ignoredCategories.length} ignored` },
      { name: 'Ignored Roles', on: settings.ignoredRoles.length > 0, subtext: `${settings.ignoredRoles.length} ignored` },
      { name: 'Trusted Roles', on: settings.trustedRoles.length > 0, subtext: `${settings.trustedRoles.length} trusted` },
    ],
    extraRows: [
      picker('ignored-channels', 'Pick ignored channels', ChannelSelectMenuBuilder,
        [ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildAnnouncement, ChannelType.GuildForum]),
      picker('ignored-categories', 'Pick ignored categories (e.g. tickets)', ChannelSelectMenuBuilder,
        [ChannelType.GuildCategory]),
      picker('ignored-roles', 'Pick ignored roles', RoleSelectMenuBuilder),
      picker('trusted-roles', 'Pick trusted roles', RoleSelectMenuBuilder),
    ],
    rows: [
      row(`Ignored Channels: ${settings.ignoredChannels.length}`, channelNames(settings.ignoredChannels),
        viewButton(cid(guild.id, userId, 'guard-exempt', 'view-ignored-channels'), 'View')),
      row(`Ignored Categories: ${settings.ignoredCategories.length}`, channelNames(settings.ignoredCategories),
        viewButton(cid(guild.id, userId, 'guard-exempt', 'view-ignored-categories'), 'View')),
      row(`Ignored Roles: ${settings.ignoredRoles.length}`, roleNames(settings.ignoredRoles),
        viewButton(cid(guild.id, userId, 'guard-exempt', 'view-ignored-roles'), 'View')),
      row(`Trusted Roles: ${settings.trustedRoles.length}`, roleNames(settings.trustedRoles),
        viewButton(cid(guild.id, userId, 'guard-exempt', 'view-trusted-roles'), 'View')),
    ],
    footer: guild.name,
    backButton: editButton(cid(guild.id, userId, 'guard-exempt', 'back-guard'), 'Back'),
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

function jarvisView(client, guild, userId) {
  const settings = jarvisSettings(guild.id);
  const personaName = settings.defaultPersona === 'friday' ? 'FRIDAY' : 'JARVIS';
  return configContainer({
    title: 'Jarvis', icon: '🤖',
    description: 'Everyone can ask by saying my name — "rnk weather in Los Angeles" — no prefix needed ("jarvis ...", /jarvis ask, and ,jarvis <ask> work too): time, weather, Wikipedia, definitions, news, jokes, todos, reminders, and YouTube/Maps/website links. Ask text is never logged or stored; todos and reminders are saved per member.',
    modules: [
      { name: 'Jarvis', on: settings.enabled, subtext: settings.enabled ? 'On for everyone' : 'Off — /jarvis and ,jarvis reply that Jarvis is off' },
      { name: 'Wake Word', on: settings.wakeWord, subtext: settings.wakeWord ? 'Say "rnk ..." or "jarvis ..." — no prefix needed' : 'Off — only /jarvis and ,jarvis work' },
      { name: 'FRIDAY Default', on: settings.defaultPersona === 'friday', subtext: `New members greet ${personaName}; anyone can switch their own with /jarvis persona` },
    ],
    select: { customId: cid(guild.id, userId, 'jarvis', 'module'), placeholder: 'Edit a module', options: [
      { label: settings.enabled ? 'Turn Jarvis Off' : 'Turn Jarvis On', value: 'toggle-enabled' },
      { label: settings.wakeWord ? 'Turn Wake Word Off' : 'Turn Wake Word On', value: 'toggle-wake' },
      { label: 'Default Persona: JARVIS', value: 'persona-jarvis' },
      { label: 'Default Persona: FRIDAY', value: 'persona-friday' },
    ] },
    rows: [
      row(`Jarvis: ${settings.enabled ? 'On' : 'Off'}`, 'Master switch for the assistant in this server',
        toggleButton(cid(guild.id, userId, 'jarvis', 'toggle-enabled'), settings.enabled)),
      row(`Wake Word: ${settings.wakeWord ? 'On' : 'Off'}`, 'Members say "rnk ..." with no prefix; off means /jarvis and ,jarvis only',
        toggleButton(cid(guild.id, userId, 'jarvis', 'toggle-wake'), settings.wakeWord)),
      row(`Default Persona: ${personaName}`, 'Greeting persona for members who have not picked their own',
        editButton(cid(guild.id, userId, 'jarvis', 'persona-cycle'), personaName)),
    ],
    footer: guild.name, backButton: backBtn(guild, userId, 'jarvis'),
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
const VIEWS = { home: homeView, tag: tagView, rep: repView, voice: voiceView, guard: guardView, icon: iconView, jarvis: jarvisView, logs: logsView };

export function configView(category, client, guild, userId) {
  try {
    if (category === 'guard-exempt') return guardExemptView(client, guild, userId);
    if (category.startsWith('guard-') && GUARD_SUBTOGGLES[category.slice(6)]) {
      return guardSubView(client, guild, userId, category.slice(6));
    }
    return (VIEWS[category] ?? homeView)(client, guild, userId);
  } catch (error) {
    console.error('[panel]', {
      panel: `config:${category}`, guildId: guild?.id ?? null, userId,
      outcome: 'render-failed', error: error?.message ?? 'Unknown error',
      stack: error?.stack ?? null,
    });
    throw error;
  }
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
  const error = checkWhitelisted(interaction);
  if (error) throw new AuthorizationError(error);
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

// Guard settings stay owner-gate (server owner, OWNER_ID, or staff
// admin), even though the rest of /config is whitelisted. Re-checked
// per press; unauthorized presses are silently ignored.
async function assertGuardAdmin(interaction) {
  if (checkGate(interaction, 'owner') !== null) {
    throw new AuthorizationError('Only the server owner, the configured bot owner, or a staff admin can change Guard settings.');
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
  const error = checkWhitelisted(interaction);
  if (error) throw new AuthorizationError(error);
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
  if (action === 'back-guard') return show('guard');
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
    else if (action === 'toggle-thanks') setRepThanksSettings(guild.id, { enabled: !repThanksSettings(guild.id, 'tag').enabled }, 'tag');
    else if (action === 'toggle-thanks-dm') setRepThanksSettings(guild.id, { dmEnabled: !repThanksSettings(guild.id, 'tag').dmEnabled }, 'tag');
    else if (action === 'toggle-thanks-perks') setRepThanksSettings(guild.id, { showPerks: !repThanksSettings(guild.id, 'tag').showPerks }, 'tag');
    else if (action === 'toggle-fg-warning') setReppingSettings(guild.id, { fgWarningDmEnabled: !reppingSettings(guild.id).fgWarningDmEnabled });
    else if (action === 'toggle-revoke-dm') setReppingSettings(guild.id, { revokeDmEnabled: !reppingSettings(guild.id).revokeDmEnabled });
    else if (action === 'toggle-rep-pic-link') {
      setReppingSettings(guild.id, { repPicLinkPermsEnabled: !reppingSettings(guild.id).repPicLinkPermsEnabled });
      await ensurePicLinkPerms(client, guild).catch(() => []);
    }
    else if (action === 'toggle-deleted-cache') setDeletedRoleSettings(guild.id, { enabled: !deletedRoleSettings(guild.id).enabled });
    else if (action === 'toggle-fg-auto-restore') setDeletedRoleSettings(guild.id, { autoRestoreFg: !deletedRoleSettings(guild.id).autoRestoreFg });
    else if (action === 'fg-grace') {
      return interaction.showModal(modal(guild.id, userId, 'tag', 'fg-grace', 'FG grace', [
        { id: 'hours', label: 'Hours before FG role drops (0-168, 0 = instant)', max: 6, value: String(reppingSettings(guild.id).fgGraceMinutes / 60) },
      ]));
    } else if (action === 'deleted-retention') {
      return interaction.showModal(modal(guild.id, userId, 'tag', 'deleted-retention', 'Deleted role cache', [
        { id: 'days', label: 'Days to keep deleted roles (1-3650)', max: 4, value: String(deletedRoleSettings(guild.id).retentionDays) },
      ]));
    }
    else if (action === 'thanks-cooldown') {
      return interaction.showModal(modal(guild.id, userId, 'tag', 'thanks-cooldown', 'Tag thank-you cooldown', [
        { id: 'hours', label: 'Hours between tag thank-yous (0-720, 0 = off)', max: 3, value: String(repThanksSettings(guild.id, 'tag').cooldownHours) },
      ]));
    } else if (action === 'thanks-preview') {
      const member = interaction.member ?? { id: userId, displayName: interaction.user.username, user: interaction.user };
      return interaction.reply({ ephemeral: true, embeds: [repThanksPreview(client, guild, member, 'adopted')] });
    } else if (action === 'message') {
      return interaction.showModal(modal(guild.id, userId, 'tag', 'message', 'Tag thank-you message', [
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
    else if (action === 'toggle-welcome') {
      setReppingSettings(guild.id, { revokeDmEnabled: !reppingSettings(guild.id).revokeDmEnabled });
    }
    else if (['toggle-tiers', 'toggle-milestones'].includes(action)) {
      const key = { 'toggle-tiers': 'tiersEnabled', 'toggle-milestones': 'milestonesEnabled' }[action];
      const streaks = getGuildSetting(guild.id, 'streaks', {}) ?? {};
      setGuildSetting(guild.id, 'streaks', { ...streaks, [key]: streaks[key] === false });
    }
    else if (action === 'toggle-leaderboard') {
      setFgSettings(guild.id, { leaderboardEnabled: !fgSettings(guild.id).leaderboardEnabled });
    } else if (action === 'toggle-vc-perm') {
      setFgSettings(guild.id, { vcPermQualifies: !fgSettings(guild.id).vcPermQualifies });
    } else if (action === 'timezone') {
      return interaction.showModal(modal(guild.id, userId, 'rep', 'timezone', 'Leaderboard timezone', [
        { id: 'timezone', label: 'IANA timezone (e.g. America/Los_Angeles)', max: 64, value: fgSettings(guild.id).timezone },
      ]));
    } else if (action === 'max-shares') {
      return interaction.showModal(modal(guild.id, userId, 'rep', 'max-shares', 'Max holders', [
        { id: 'max', label: 'Max holders per FG role (0-100)', max: 3, value: String(config.max_shares) },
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
    } else if (action === 'toggle-vanity-offline') {
      const enabling = !reppingSettings(guild.id).vanityOfflineRemoveEnabled;
      setReppingSettings(guild.id, { vanityOfflineRemoveEnabled: enabling });
      if (enabling) {
        await interaction.deferUpdate();
        await reconcileCachedVanityPresences(client, guild);
        return interaction.editReply(configView('voice', client, guild, userId));
      }
    } else if (action === 'toggle-vanity-pic-link') {
      setReppingSettings(guild.id, { vanityPicLinkPermsEnabled: !reppingSettings(guild.id).vanityPicLinkPermsEnabled });
      await ensurePicLinkPerms(client, guild).catch(() => []);
    } else if (action === 'vanity-offline-debounce') {
      return interaction.showModal(modal(guild.id, userId, 'voice', 'vanity-offline-debounce', 'Vanity offline debounce', [
        { id: 'seconds', label: 'Seconds offline before Vanity VC drops (0-300)', max: 3, value: String(reppingSettings(guild.id).vanityOfflineDebounceSeconds) },
      ]));
    } else if (action === 'vanity-dm-cap') {
      return interaction.showModal(modal(guild.id, userId, 'voice', 'vanity-dm-cap', 'Vanity DM cap', [
        { id: 'hours', label: 'Hours per vanity DM cap (0-720, 0 = no cap)', max: 3, value: String(reppingSettings(guild.id).vanityDmCapHours) },
      ]));
    } else if (action === 'toggle-vanity-thanks') setRepThanksSettings(guild.id, { enabled: !repThanksSettings(guild.id, 'vanity').enabled }, 'vanity');
    else if (action === 'toggle-vanity-thanks-dm') setRepThanksSettings(guild.id, { dmEnabled: !repThanksSettings(guild.id, 'vanity').dmEnabled }, 'vanity');
    else if (action === 'toggle-vanity-thanks-perks') setRepThanksSettings(guild.id, { showPerks: !repThanksSettings(guild.id, 'vanity').showPerks }, 'vanity');
    else if (action === 'vanity-thanks-cooldown') {
      return interaction.showModal(modal(guild.id, userId, 'voice', 'vanity-thanks-cooldown', 'Vanity thank-you cooldown', [
        { id: 'hours', label: 'Hours between vanity thank-yous (0-720, 0 = off)', max: 3, value: String(repThanksSettings(guild.id, 'vanity').cooldownHours) },
      ]));
    } else if (action === 'vanity-thanks-preview') {
      const member = interaction.member ?? { id: userId, displayName: interaction.user.username, user: interaction.user };
      return interaction.reply({ ephemeral: true, embeds: [repThanksPreview(client, guild, member, 'vanity')] });
    } else if (action === 'vanity-message') {
      return interaction.showModal(modal(guild.id, userId, 'voice', 'vanity-message', 'Vanity thank-you message', [
        { id: 'message', label: 'Message ({user.mention} {tag} {server})', paragraph: true, required: false, max: 1000, value: rep.vanity_message ?? '' },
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
    } else if (action === 'staff-admin-roles') {
      setGuardSettings(guild.id, { staffAdminRoles: interaction.values ?? [] });
    } else if (action.startsWith('module-')) {
      const mod = action.slice(7);
      const settings = guardSettings(guild.id);
      setGuardSettings(guild.id, { modules: { ...(settings.modules ?? {}), [mod]: settings.modules?.[mod] === false } });
    } else if (action.startsWith('preset-')) {
      applyGuardPreset(guild.id, action.slice(7));
    } else if (action.startsWith('subview-')) {
      return show(`guard-${action.slice(8)}`);
    } else if (action === 'exemptions') {
      return show('guard-exempt');
    } else if (action === 'toggle-log-unguarded') {
      setGuardSettings(guild.id, { logUnguarded: !guardSettings(guild.id).logUnguarded });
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

  if (category.startsWith('guard-') && category !== 'guard-exempt') {
    await assertGuardAdmin(interaction);
    const mod = category.slice(6);
    if (action.startsWith('sub-')) {
      const sub = action.slice(4);
      const current = guardSettings(guild.id).sub[mod]?.[sub] !== false;
      setGuardSubEnabled(guild.id, mod, sub, !current);
    } else return;
    return show(category);
  }

  if (category === 'guard-exempt') {
    await assertGuardAdmin(interaction);
    const key = {
      'ignored-channels': 'ignoredChannels',
      'ignored-categories': 'ignoredCategories',
      'ignored-roles': 'ignoredRoles',
      'trusted-roles': 'trustedRoles',
    }[action];
    if (action === 'view' || action.startsWith('view-')) return show('guard-exempt');
    if (!key) return;
    setGuardSettings(guild.id, { [key]: interaction.values ?? [] });
    return show('guard-exempt');
  }

  if (category === 'jarvis') {
    if (action === 'toggle-enabled') {
      setJarvisSettings(guild.id, { enabled: !jarvisSettings(guild.id).enabled });
    } else if (action === 'toggle-wake') {
      setJarvisSettings(guild.id, { wakeWord: !jarvisSettings(guild.id).wakeWord });
    } else if (action === 'persona-jarvis' || action === 'persona-friday') {
      setJarvisSettings(guild.id, { defaultPersona: action.slice(8) });
    } else if (action === 'persona-cycle') {
      setJarvisSettings(guild.id, {
        defaultPersona: jarvisSettings(guild.id).defaultPersona === 'friday' ? 'jarvis' : 'friday',
      });
    } else return;
    return show('jarvis');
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
  const error = checkWhitelisted(interaction);
  if (error) throw new AuthorizationError(error);
  const guild = interaction.guild;
  const userId = interaction.user.id;
  const { category } = parsed;
  let { action } = parsed;
  if (action === 'module' && interaction.values?.[0]) action = interaction.values[0];
  const value = (id) => interaction.fields.getTextInputValue(id).trim();

  if (category === 'tag' && action === 'fg-grace') {
    const hours = Number(value('hours'));
    if (!Number.isFinite(hours) || hours < 0 || hours > 168) {
      throw new BotError('BAD_INPUT', 'FG grace must be 0-168 hours (0 drops the FG role instantly).');
    }
    setReppingSettings(guild.id, { fgGraceMinutes: Math.round(hours * 60) });
  } else if (category === 'tag' && action === 'deleted-retention') {
    const days = Number(value('days'));
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      throw new BotError('BAD_INPUT', 'Retention must be 1-3650 days.');
    }
    setDeletedRoleSettings(guild.id, { retentionDays: days });
  } else if (category === 'tag' && action === 'thanks-cooldown') {
    const hours = Number(value('hours'));
    if (!Number.isFinite(hours) || hours < 0 || hours > 720) {
      throw new BotError('BAD_INPUT', 'Cooldown must be 0-720 hours (0 turns it off).');
    }
    setRepThanksSettings(guild.id, { cooldownHours: hours }, 'tag');
  } else if (category === 'voice' && action === 'vanity-thanks-cooldown') {
    const hours = Number(value('hours'));
    if (!Number.isFinite(hours) || hours < 0 || hours > 720) {
      throw new BotError('BAD_INPUT', 'Cooldown must be 0-720 hours (0 turns it off).');
    }
    setRepThanksSettings(guild.id, { cooldownHours: hours }, 'vanity');
  } else if (category === 'voice' && action === 'vanity-offline-debounce') {
    const seconds = Number(value('seconds'));
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > 300) {
      throw new BotError('BAD_INPUT', 'Debounce must be 0-300 seconds.');
    }
    setReppingSettings(guild.id, { vanityOfflineDebounceSeconds: seconds });
  } else if (category === 'voice' && action === 'vanity-dm-cap') {
    const hours = Number(value('hours'));
    if (!Number.isInteger(hours) || hours < 0 || hours > 720) {
      throw new BotError('BAD_INPUT', 'Vanity DM cap must be 0-720 hours (0 turns the cap off).');
    }
    setReppingSettings(guild.id, { vanityDmCapHours: hours });
  } else if (category === 'voice' && action === 'vanity-message') {
    upsertRepConfig(guild.id, { vanity_message: value('message') || null });
  } else if (category === 'tag' && action === 'message') {
    upsertTagConfig(guild.id, { adoption_message: value('message') || null });
  } else if (category === 'rep' && action === 'max-shares') {
    const max = Number(value('max'));
    if (!Number.isInteger(max) || max < 0 || max > 100) throw new BotError('BAD_INPUT', 'Max shares must be a whole number from 0 to 100.');
    upsertPersonalRoleConfig(guild.id, { max_shares: max });
  } else if (category === 'rep' && action === 'timezone') {
    const timezone = value('timezone');
    if (!validTimezone(timezone)) {
      throw new BotError('BAD_INPUT', 'Use an IANA timezone like America/Los_Angeles or Europe/London.');
    }
    setFgSettings(guild.id, { timezone });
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
    if (checkGate(interaction, 'owner') !== null) throw new AuthorizationError('Only the server owner, the configured bot owner, or a staff admin can change Guard settings.');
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
