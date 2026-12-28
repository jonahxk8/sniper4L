import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelSelectMenuBuilder,
  ChannelType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';
import { configContainer } from '../configStyle.js';
import { markBotAction } from '../botActions.js';
import { bleedEmbed } from '../bleed.js';
import {
  getGuardConfig, getIconConfig, getTagConfig, listIconImages, upsertIconConfig, upsertPersonalRoleConfig,
  upsertRepConfig, upsertTagConfig,
} from '../database.js';
import { BotError } from '../errors.js';
import { logEvent, logSettings, setLogSettings } from '../logs.js';
import { checkWhitelisted } from '../permissions.js';
import { checkGate } from '../capabilities.js';
import { ensureRepRole } from '../repRewards.js';
import { colors } from '../ui.js';
import { initializeGuard } from '../vanityGuard.js';

// /setup wizard (phase 2 item 5). Bleed Antinuke-style Components V2 panel:
// dark container, title + divider, Modules list with toggle indicators,
// full-width module select, label/control rows with grey subtext, counts.
// Panels use the shared src/configStyle.js configContainer(). V2 messages
// carry no embeds/content, and every update of this panel stays V2.
export const data = new SlashCommandBuilder()
  .setName('setup')
  .setDescription('Guided setup: log channel, Tag, Rep, Voice, Guard, Icon');

const STATE_TTL_MS = 15 * 60 * 1000;
const LOG_CHANNEL_NAMES = ['bot-logs', 'server-logs', 'sniper-logs', 'mod-logs', 'logs'];
const MODULES = Object.freeze([
  { key: 'tag', label: 'Server Tag', subtext: 'Tag detection, reward role, adoption logs' },
  { key: 'rep', label: 'FG Roles', subtext: 'Shared Rep role plus FG roles for tag wearers' },
  { key: 'voice', label: 'Voice Rewards', subtext: 'Top 10 VC daily award and Vanity VC role (separate roles)' },
  { key: 'guard', label: 'Guard', subtext: 'Baseline protection; owner confirms the baseline separately' },
  { key: 'icon', label: 'Icon Cycler', subtext: 'Cycle saved server icons; add images with /icon add' },
]);
const states = new Map(); // guildId:userId -> wizard state

const cid = (guildId, userId, action) => `setup:${guildId}:${userId}:${action}`;


function pruneStates() {
  const now = Date.now();
  for (const [key, state] of states) if (state.expiresAt < now) states.delete(key);
}

function freshState(guild, userId) {
  const logs = logSettings(guild.id);
  return {
    guildId: guild.id,
    userId,
    toggles: { tag: true, rep: true, voice: true, guard: true, icon: false },
    channelId: logs.channelId && guild.channels.cache.has(logs.channelId)
      ? logs.channelId : null,
    // Optional: public adoption announcements. Unset = same as log channel.
    announcementChannelId: (() => {
      const id = getTagConfig(guild.id)?.announcement_channel_id;
      return id && guild.channels.cache.has(id) ? id : null;
    })(),
    createChannel: false,
    pendingLines: null,
    expiresAt: Date.now() + STATE_TTL_MS,
  };
}

function getState(guild, userId) {
  pruneStates();
  const key = `${guild.id}:${userId}`;
  let state = states.get(key);
  if (!state) {
    state = freshState(guild, userId);
    states.set(key, state);
  }
  state.expiresAt = Date.now() + STATE_TTL_MS;
  return state;
}

function existingLogChannel(guild) {
  const logs = logSettings(guild.id);
  if (logs.channelId) {
    const channel = guild.channels.cache.get(logs.channelId);
    if (channel?.isTextBased()) return channel;
  }
  return [...guild.channels.cache.values()].find((channel) =>
    channel.isTextBased() && LOG_CHANNEL_NAMES.includes(channel.name.toLowerCase())) ?? null;
}

export function setupView(client, guild, state) {
  const guard = getGuardConfig(guild.id);
  const iconCount = listIconImages(guild.id).length;
  const onCount = MODULES.filter((m) => state.toggles[m.key]).length;
  const channelValue = state.channelId
    ? `<#${state.channelId}>`
    : state.createChannel ? 'Will create #bot-logs on Done' : 'Not set';
  const announcementValue = state.announcementChannelId
    ? `<#${state.announcementChannelId}>` : 'Same as log channel';
  return configContainer({
    title: 'Setup',
    description: `Set up **${guild.name}** in one panel. Off means skip — existing settings are left alone. Safe to re-run.`,
    modules: MODULES.map((m) => ({
      name: m.label,
      on: state.toggles[m.key],
      subtext: m.key === 'guard' && guard?.enabled ? `${m.subtext} (already on)`
        : m.key === 'icon' ? `${m.subtext} (${iconCount} icon(s) saved)` : m.subtext,
    })),
    select: {
      customId: cid(guild.id, state.userId, 'toggle'),
      placeholder: 'Edit a module',
      options: MODULES.map((m) => ({
        value: m.key,
        label: `${m.label} — ${state.toggles[m.key] ? 'On' : 'Off'}`,
        description: `Tap to turn ${state.toggles[m.key] ? 'off (skip)' : 'on'}`,
      })),
    },
    rows: [{
      label: `Log channel — ${channelValue}`,
      subtext: 'Guard, role, icon, backup, doctor, and tag logs go here. Pick below or create one.',
      button: new ButtonBuilder()
        .setCustomId(cid(guild.id, state.userId, 'create-channel'))
        .setLabel('Create log channel')
        .setStyle(ButtonStyle.Secondary),
    }, {
      label: `Announcement channel — ${announcementValue}`,
      subtext: 'Optional: public adoption/thank-you messages. Leave unset to use the log channel.',
    }],
    extraRows: [
      new ActionRowBuilder().addComponents(
        new ChannelSelectMenuBuilder()
          .setCustomId(cid(guild.id, state.userId, 'channel'))
          .setPlaceholder('Pick the log channel')
          .setMinValues(0)
          .setMaxValues(1)
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
      ),
      new ActionRowBuilder().addComponents(
        new ChannelSelectMenuBuilder()
          .setCustomId(cid(guild.id, state.userId, 'announcement-channel'))
          .setPlaceholder('Pick the announcement channel (optional)')
          .setMinValues(0)
          .setMaxValues(1)
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
      ),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(cid(guild.id, state.userId, 'done'))
          .setLabel(`Done (${onCount}/${MODULES.length} modules on)`)
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(cid(guild.id, state.userId, 'cancel'))
          .setLabel('Cancel')
          .setStyle(ButtonStyle.Secondary),
      ),
    ],
    footer: `${guild.name} · Guard baseline needs a separate owner confirmation`,
  });
}

export function guardConfirmView(guild, state, lines) {
  return configContainer({
    title: 'Guard baseline',
    icon: '⚠️',
    description: 'One separate confirmation before protection turns on.',
    rows: [
      {
        label: 'What happens',
        subtext: 'The current server name/icon/vanity, channels and overwrites, roles, emojis, stickers, and webhooks are saved as the baseline. After that, only the server owner, the configured bot owner, and allowlisted users may change them — everyone else\'s changes, including unverified ones, are reverted automatically.',
      },
      {
        label: 'Before you confirm',
        subtext: 'Make sure the server looks the way you want it to stay. You can refresh the baseline later with /guard setup, and manage who is trusted with /guard whitelist.',
      },
      ...(lines.length ? [{
        label: `Already applied — ${lines.length} step(s)`,
        subtext: lines.map((l) => `${l.label}: ${l.value ?? ''}`).join('\n').slice(0, 900),
      }] : []),
    ],
    extraRows: [new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(cid(guild.id, state.userId, 'guard-confirm'))
        .setLabel('Save baseline and enable Guard')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(cid(guild.id, state.userId, 'guard-skip'))
        .setLabel('Finish without Guard')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(cid(guild.id, state.userId, 'back'))
        .setLabel('Back')
        .setStyle(ButtonStyle.Secondary),
    )],
    footer: `${guild.name} · Only the configured bot owner can confirm the baseline`,
  });
}

export function resultView(guild, userId, lines) {
  return configContainer({
    title: 'Setup complete',
    description: `**${guild.name}** is set up. Run /doctor to verify permissions and hierarchy, /config to fine-tune.`,
    rows: [
      ...lines.slice(0, 24).map((line) => ({
        label: line.value ? `${line.label} — ${line.value}` : line.label,
        subtext: line.subtext ?? null,
      })),
      ...(lines.length > 24
        ? [{ label: `+${lines.length - 24} more step(s)`, subtext: 'See /logs for the full setup record.' }]
        : []),
    ],
    extraRows: [new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(cid(guild.id, userId, 'close'))
        .setLabel('Close')
        .setStyle(ButtonStyle.Secondary),
    )],
    footer: guild.name,
  });
}

async function resolveLogChannel(guild, state, lines) {
  if (state.channelId && guild.channels.cache.has(state.channelId)) {
    return guild.channels.cache.get(state.channelId);
  }
  const existing = existingLogChannel(guild);
  if (existing) {
    lines.push({ label: 'Log channel', value: `<#${existing.id}>`, subtext: 'Reused the existing log channel.' });
    return existing;
  }
  if (!state.createChannel) {
    lines.push({ label: 'Log channel', value: 'Skipped', subtext: 'No channel picked. Logs stay off until you pick one in /setup.' });
    return null;
  }
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
    lines.push({ label: 'Log channel', value: 'Failed', subtext: 'Bot needs Manage Channels to create #bot-logs. Pick an existing channel instead.' });
    return null;
  }
  markBotAction(guild.id, 'channel-create');
  const channel = await guild.channels.create({
    name: 'bot-logs',
    type: ChannelType.GuildText,
    topic: 'Bot logs: guard, roles, icons, backups, doctor, tag events.',
    permissionOverwrites: [
      { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
      {
        id: guild.members.me.id,
        allow: [
          PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
        ],
      },
    ],
    reason: 'Setup wizard log channel',
  });
  lines.push({ label: 'Log channel', value: `<#${channel.id}>`, subtext: 'Created #bot-logs (hidden from @everyone).' });
  return channel;
}

// Applies everything except the guard baseline. Each module is isolated:
// one failure is reported in the result and does not abort the rest.
async function applySetup(client, guild, state) {
  const lines = [];
  const step = async (label, fn) => {
    try { await fn(); } catch (error) {
      lines.push({ label, value: 'Failed', subtext: String(error?.message ?? error).slice(0, 300) });
    }
  };

  const logChannel = await resolveLogChannel(guild, state, lines)
    .catch((error) => {
      lines.push({ label: 'Log channel', value: 'Failed', subtext: String(error?.message ?? error).slice(0, 300) });
      return null;
    });
  if (logChannel) {
    setLogSettings(guild.id, { channelId: logChannel.id });
    if (!lines.some((l) => l.label === 'Log channel')) {
      lines.push({ label: 'Log channel', value: `<#${logChannel.id}>`, subtext: 'Logs will post here.' });
    }
  }

  let repRole = null;
  if (state.toggles.rep) {
    await step('Rep / Personal Roles', async () => {
      upsertPersonalRoleConfig(guild.id, { enabled: 1 });
      upsertRepConfig(guild.id, { rep_role_enabled: 1 });
      markBotAction(guild.id, 'role-create');
      repRole = await ensureRepRole(guild, 'rep');
      lines.push({
        label: 'Rep / Personal Roles', value: `<@&${repRole.id}>`,
        subtext: 'FG roles on for tag wearers (,fg create). Shared Rep role ready.',
      });
    });
  } else {
    lines.push({ label: 'Rep / Personal Roles', value: 'Skipped', subtext: 'Left as-is.' });
  }

  if (state.toggles.tag) {
    await step('Server Tag', async () => {
      const patch = { enabled: 1 };
      if (logChannel) patch.log_channel_id = logChannel.id;
      // Announcement defaults to the log channel when not picked separately.
      patch.announcement_channel_id = state.announcementChannelId ?? logChannel?.id ?? null;
      if (repRole) patch.reward_role_id = repRole.id;
      upsertTagConfig(guild.id, patch);
      lines.push({
        label: 'Server Tag', value: 'On',
        subtext: repRole
          ? 'Tag wearers get the Rep role and can make an FG role.'
          : 'Tag detection on. Pick a reward role in /config if you want one.',
      });
    });
  } else {
    lines.push({ label: 'Server Tag', value: 'Skipped', subtext: 'Left as-is.' });
  }

  if (state.toggles.voice) {
    await step('Voice Rewards', async () => {
      await guild.channels.fetch().catch(() => null);
      markBotAction(guild.id, 'role-create');
      const vanityRole = await ensureRepRole(guild, 'vanity_vc');
      markBotAction(guild.id, 'role-create');
      const top10Role = await ensureRepRole(guild, 'top10');
      upsertRepConfig(guild.id, { top10_daily_enabled: 1 });
      lines.push({
        label: 'Voice Rewards', value: 'On',
        subtext: `Daily Top 10 awards <@&${top10Role.id}>. Vanity VC role <@&${vanityRole.id}> is separate — set the vanity code in /config to enable that reward.`,
      });
    });
  } else {
    lines.push({ label: 'Voice Rewards', value: 'Skipped', subtext: 'Left as-is.' });
  }

  if (state.toggles.icon) {
    await step('Icon Cycler', async () => {
      const images = listIconImages(guild.id);
      if (!images.length) {
        lines.push({
          label: 'Icon Cycler', value: 'Skipped',
          subtext: 'No icons saved yet. Add images with /icon add, then /icon start.',
        });
        return;
      }
      const interval = getIconConfig(guild.id)?.interval_minutes ?? 30;
      const config = upsertIconConfig(guild.id, {
        enabled: 1,
        next_run_at: Date.now() + interval * 60_000,
      });
      lines.push({
        label: 'Icon Cycler', value: 'On',
        subtext: `Cycling ${images.length} saved icon(s) every ${config.interval_minutes} minutes.`,
      });
    });
  } else {
    lines.push({ label: 'Icon Cycler', value: 'Skipped', subtext: 'Left as-is. Add icons with /icon add.' });
  }
  return lines;
}

export async function execute(interaction, client) {
  if (!interaction.guild) throw new BotError('GUILD_ONLY', 'This command is guild-only.');
  const error = checkWhitelisted(interaction);
  if (error) throw new BotError('MISSING_PERMISSION', error);
  const state = getState(interaction.guild, interaction.user.id);
  state.pendingLines = null;
  const view = setupView(client, interaction.guild, state);
  await interaction.reply({ ...view, flags: view.flags | MessageFlags.Ephemeral });
}

export async function handleSetupComponent(interaction, client) {
  const parts = String(interaction.customId ?? '').split(':');
  if (parts.length < 4 || parts[0] !== 'setup') return;
  const [, guildId, ownerId, action] = parts;
  if (guildId !== interaction.guildId) return;
  const guild = interaction.guild;

  if (ownerId !== interaction.user.id) {
    await interaction.reply({
      ephemeral: true,
      embeds: [bleedEmbed(client, {
        title: 'Panel not owned',
        summary: 'Only the user who opened this setup panel can use it. Run /setup for your own.',
        accent: colors.warning,
        footer: guild.name,
      })],
    });
    return;
  }
  const error = checkWhitelisted(interaction);
  if (error) throw new BotError('MISSING_PERMISSION', error);
  if (action === 'close') {
    await interaction.update({
      ...configContainer({
        title: 'Setup',
        description: 'Closed. Run /setup any time to change modules, /doctor to verify.',
        footer: guild.name,
      }),
    });
    return;
  }
  const state = getState(guild, interaction.user.id);
  const showSetup = () => interaction.update(setupView(client, guild, state));

  if (action === 'toggle') {
    const key = interaction.values?.[0];
    if (key in state.toggles) state.toggles[key] = !state.toggles[key];
    return showSetup();
  }
  if (action === 'channel') {
    state.channelId = interaction.values?.[0] ?? null;
    if (state.channelId) state.createChannel = false;
    return showSetup();
  }
  if (action === 'announcement-channel') {
    state.announcementChannelId = interaction.values?.[0] ?? null;
    return showSetup();
  }
  if (action === 'create-channel') {
    const existing = existingLogChannel(guild);
    if (existing) {
      state.channelId = existing.id;
      state.createChannel = false;
    } else {
      state.channelId = null;
      state.createChannel = true;
    }
    return showSetup();
  }
  if (action === 'cancel') {
    states.delete(`${guild.id}:${interaction.user.id}`);
    await interaction.update(configContainer({
      title: 'Setup cancelled',
      description: `Nothing was changed in **${guild.name}**.`,
      footer: guild.name,
    }));
    return;
  }
  if (action === 'back') return showSetup();

  if (action === 'done') {
    await interaction.deferUpdate();
    const lines = await applySetup(client, guild, state);
    const guard = getGuardConfig(guild.id);
    if (state.toggles.guard && guard?.enabled) {
      lines.push({ label: 'Guard', value: 'Already on', subtext: 'Baseline left untouched. Refresh it with /guard setup if the server changed.' });
    } else if (!state.toggles.guard) {
      lines.push({ label: 'Guard', value: 'Skipped', subtext: guard?.enabled ? 'Guard was already on and stays on.' : 'Protection stays off until the owner runs /guard setup.' });
    }
    if (state.toggles.guard && !guard?.enabled) {
      state.pendingLines = lines;
      await interaction.editReply(guardConfirmView(guild, state, lines));
      return;
    }
    states.delete(`${guild.id}:${interaction.user.id}`);
    logEvent(client, guild, 'doctor', {
      title: 'Setup completed',
      summary: `Setup wizard finished in **${guild.name}** by <@${interaction.user.id}>.`,
    });
    await interaction.editReply(resultView(guild, interaction.user.id, lines));
    return;
  }

  if (action === 'guard-skip') {
    const lines = [...(state.pendingLines ?? []),
      { label: 'Guard', value: 'Skipped', subtext: 'No baseline saved. The owner can enable it later with /guard setup.' }];
    states.delete(`${guild.id}:${interaction.user.id}`);
    await interaction.update(resultView(guild, interaction.user.id, lines));
    return;
  }

  if (action === 'guard-confirm') {
    if (checkGate(interaction, 'owner') !== null) {
      await interaction.reply({
        ephemeral: true,
        embeds: [bleedEmbed(client, {
          title: 'Owner only',
          summary: 'Only the server owner or the configured bot owner can save the guard baseline. Everything else from setup was already applied — use "Finish without Guard", or ask the owner to run /guard setup.',
          alert: true,
          accent: colors.warning,
          footer: guild.name,
        })],
      });
      return;
    }
    await interaction.deferUpdate();
    const lines = [...(state.pendingLines ?? [])];
    try {
      const config = await initializeGuard(guild);
      lines.push({
        label: 'Guard', value: 'On',
        subtext: `Baseline saved (${config.channel_snapshot.channels.length} channels/categories). Unauthorized changes will be reverted.`,
      });
      logEvent(client, guild, 'guard', {
        title: 'Guard baseline saved',
        summary: `Guard baseline for **${guild.name}** was saved via /setup by <@${interaction.user.id}>.`,
        alert: true,
      });
    } catch (guardError) {
      lines.push({ label: 'Guard', value: 'Failed', subtext: String(guardError?.message ?? guardError).slice(0, 300) });
    }
    states.delete(`${guild.id}:${interaction.user.id}`);
    await interaction.editReply(resultView(guild, interaction.user.id, lines));
  }
}
