import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelSelectMenuBuilder, ChannelType,
  ModalBuilder, RoleSelectMenuBuilder, SlashCommandBuilder, StringSelectMenuBuilder,
  TextInputBuilder, TextInputStyle, UserSelectMenuBuilder,
} from 'discord.js';
import {
  getGuardConfig, getRepConfig, getTagConfig, listIconImages, upsertGuardConfig,
  upsertIconConfig, upsertPersonalRoleConfig, upsertRepConfig, upsertTagConfig,
} from '../database.js';
import { BotError } from '../errors.js';
import { badgeName } from '../guildTag.js';
import {
  applyNextIcon, clearAllIconImages, iconConfig, startIconCycler, stopIconCycler, validateInterval,
} from '../iconCycler.js';
import { iconStatusEmbed } from './icon.js';
import { parsePanelCustomId } from '../panel.js';
import { personalConfig } from '../personalRoles.js';
import { checkManageGuild } from '../permissions.js';
import { disableVanityRewards, ensureRepRole, reconcileCachedVanityPresences } from '../repRewards.js';
import { colors, makeEmbed } from '../ui.js';
import { addGuardAllowlistUser, initializeGuard, removeGuardAllowlistUser } from '../vanityGuard.js';

const OWNER_ID = process.env.OWNER_ID;
export const CATEGORIES = Object.freeze([
  { value: 'tag', label: 'Server Tag', description: 'Tag detection, reward role, logs' },
  { value: 'rep', label: 'Rep / Personal Roles', description: 'Personal roles for tag wearers, sharing' },
  { value: 'voice', label: 'Voice Rewards', description: 'Top 10 VC and Vanity VC (separate roles)' },
  { value: 'guard', label: 'Guard', description: 'Audit-log protection and allowlist' },
  { value: 'icon', label: 'Icon Cycler', description: 'Cycle server icon images/GIFs' },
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

function homeView(client, guild, userId) {
  const tag = getTagConfig(guild.id);
  const rep = getRepConfig(guild.id);
  const guard = getGuardConfig(guild.id);
  const icon = iconConfig(guild.id);
  const personal = personalConfig(guild.id);
  return {
    embeds: [makeEmbed(client, {
      title: 'Config',
      description: 'Pick a category. Defaults handle the rest — setup is one panel per feature.',
      accent: colors.info,
      fields: [
        { name: 'Server Tag', value: onOff(tag?.enabled), inline: true },
        { name: 'Personal rep roles', value: onOff(personal.enabled), inline: true },
        { name: 'Voice rewards', value: `Top 10 ${onOff(rep?.top10_daily_enabled || rep?.top10_weekly_enabled)} / Vanity ${onOff(rep?.vanity_vc_enabled)}`, inline: true },
        { name: 'Guard', value: onOff(guard?.enabled), inline: true },
        { name: 'Icon cycler', value: `${onOff(icon.enabled)} (${listIconImages(guild.id).length} icons)`, inline: true },
      ],
      footer: guild.name,
    })],
    components: [new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(cid(guild.id, userId, 'home', 'category'))
        .setPlaceholder('Pick a category to configure')
        .addOptions(CATEGORIES),
    )],
  };
}

function tagView(client, guild, userId) {
  const config = getTagConfig(guild.id) ?? upsertTagConfig(guild.id, {});
  return {
    embeds: [makeEmbed(client, {
      title: 'Config | Server Tag',
      description: 'Tag wearers get the reward role and can make a personal role with ,rr create.',
      accent: colors.info,
      fields: [
        { name: 'System', value: onOff(config.enabled), inline: true },
        { name: 'Reward role', value: roleMention(guild, config.reward_role_id), inline: true },
        { name: 'Log channel', value: config.log_channel_id ? `<#${config.log_channel_id}>` : 'Not set', inline: true },
        { name: 'Remove on drop', value: onOff(config.remove_on_drop), inline: true },
        { name: 'Adopt/drop logs', value: onOff(config.log_adopt_drop), inline: true },
        { name: 'Server tag', value: config.observed_tag ?? 'Unknown', inline: true },
        { name: 'Badge', value: badgeName(config.observed_badge_type), inline: true },
        { name: 'Adoption message', value: config.adoption_message ? 'Configured' : 'Default', inline: true },
      ],
      footer: guild.name,
    })],
    components: [
      new ActionRowBuilder().addComponents(
        new RoleSelectMenuBuilder().setCustomId(cid(guild.id, userId, 'tag', 'role'))
          .setPlaceholder('Pick the reward role').setMinValues(0).setMaxValues(1),
      ),
      new ActionRowBuilder().addComponents(
        new ChannelSelectMenuBuilder().setCustomId(cid(guild.id, userId, 'tag', 'channel'))
          .setPlaceholder('Pick the announcement/log channel').setMinValues(0).setMaxValues(1)
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
      ),
      new ActionRowBuilder().addComponents(
        btn(guild.id, userId, 'tag', 'toggle-system', config.enabled ? 'Turn system off' : 'Turn system on', ButtonStyle.Primary),
        btn(guild.id, userId, 'tag', 'toggle-drop', config.remove_on_drop ? 'Keep role on drop' : 'Remove role on drop'),
        btn(guild.id, userId, 'tag', 'toggle-log', config.log_adopt_drop ? 'Turn logs off' : 'Turn logs on'),
        btn(guild.id, userId, 'tag', 'message', 'Adoption message'),
      ),
      backRow(guild.id, userId, 'tag'),
    ],
  };
}

function repView(client, guild, userId) {
  const personal = personalConfig(guild.id);
  const rep = getRepConfig(guild.id);
  return {
    embeds: [makeEmbed(client, {
      title: 'Config | Rep / Personal Roles',
      description: 'Tag wearers make their own role with ,rr create, customize it with ,rr commands, and share it with ,rr share.',
      accent: colors.info,
      fields: [
        { name: 'Personal roles', value: onOff(personal.enabled), inline: true },
        { name: 'Shared Rep role', value: `${roleMention(guild, rep?.rep_role_id)} (${onOff(rep?.rep_role_enabled)})`, inline: true },
        { name: 'Anchor role', value: personal.anchor_role_id ? `<@&${personal.anchor_role_id}>` : 'Below bot role', inline: true },
        { name: 'Max shares per role', value: String(personal.max_shares), inline: true },
        { name: 'Hoist allowed', value: personal.allow_hoist ? 'Yes' : 'No', inline: true },
        { name: 'Mentionable allowed', value: personal.allow_mentionable ? 'Yes' : 'No', inline: true },
        { name: 'Icons allowed', value: personal.allow_icon ? 'Yes' : 'No', inline: true },
      ],
      footer: guild.name,
    })],
    components: [
      new ActionRowBuilder().addComponents(
        new RoleSelectMenuBuilder().setCustomId(cid(guild.id, userId, 'rep', 'anchor'))
          .setPlaceholder('Personal roles sit just below this role').setMinValues(0).setMaxValues(1),
      ),
      new ActionRowBuilder().addComponents(
        btn(guild.id, userId, 'rep', 'toggle-enabled', personal.enabled ? 'Turn personal roles off' : 'Turn personal roles on', ButtonStyle.Primary),
        btn(guild.id, userId, 'rep', 'toggle-hoist', personal.allow_hoist ? 'Disallow hoist' : 'Allow hoist'),
        btn(guild.id, userId, 'rep', 'toggle-mentionable', personal.allow_mentionable ? 'Disallow mentionable' : 'Allow mentionable'),
        btn(guild.id, userId, 'rep', 'toggle-icon', personal.allow_icon ? 'Disallow icons' : 'Allow icons'),
        btn(guild.id, userId, 'rep', 'max-shares', 'Max shares'),
      ),
      backRow(guild.id, userId, 'rep'),
    ],
  };
}

function voiceView(client, guild, userId) {
  const rep = getRepConfig(guild.id) ?? upsertRepConfig(guild.id, {});
  return {
    embeds: [makeEmbed(client, {
      title: 'Config | Voice Rewards',
      description: 'Top 10 VC and Vanity VC are two separate roles with separate permissions.',
      accent: colors.info,
      fields: [
        { name: 'Top 10 VC role', value: roleMention(guild, rep.top10_role_id), inline: true },
        { name: 'Daily Top 10', value: onOff(rep.top10_daily_enabled), inline: true },
        { name: 'Weekly Top 10', value: onOff(rep.top10_weekly_enabled), inline: true },
        { name: 'Vanity VC role', value: roleMention(guild, rep.vanity_vc_role_id), inline: true },
        { name: 'Vanity reward', value: onOff(rep.vanity_vc_enabled), inline: true },
        { name: 'Vanity code', value: rep.vanity_code ? `/${rep.vanity_code}` : 'Not set', inline: true },
        { name: 'Abuse guard', value: `${onOff(rep.abuse_guard_enabled)} (${rep.abuse_threshold} per ${rep.abuse_window_minutes}m)`, inline: true },
      ],
      footer: guild.name,
    })],
    components: [
      new ActionRowBuilder().addComponents(
        btn(guild.id, userId, 'voice', 'setup', 'Create/repair roles', ButtonStyle.Primary),
        btn(guild.id, userId, 'voice', 'toggle-daily', rep.top10_daily_enabled ? 'Daily Top 10 off' : 'Daily Top 10 on'),
        btn(guild.id, userId, 'voice', 'toggle-weekly', rep.top10_weekly_enabled ? 'Weekly Top 10 off' : 'Weekly Top 10 on'),
        btn(guild.id, userId, 'voice', 'toggle-vanity', rep.vanity_vc_enabled ? 'Vanity VC off' : 'Vanity VC on'),
      ),
      new ActionRowBuilder().addComponents(
        btn(guild.id, userId, 'voice', 'vanity-code', 'Vanity code'),
        btn(guild.id, userId, 'voice', 'toggle-abuse', rep.abuse_guard_enabled ? 'Abuse guard off' : 'Abuse guard on'),
        btn(guild.id, userId, 'voice', 'abuse-settings', 'Abuse threshold/window'),
      ),
      backRow(guild.id, userId, 'voice'),
    ],
  };
}

function guardView(client, guild, userId) {
  const guard = getGuardConfig(guild.id);
  return {
    embeds: [makeEmbed(client, {
      title: 'Config | Guard',
      description: 'Only the server owner, the configured bot owner, and allowlisted users may change guarded settings. Other changes — including unverified ones — are reverted from the baseline. The bot never reverts its own actions.',
      accent: guard?.enabled ? colors.success : colors.warning,
      fields: [
        { name: 'Guard', value: onOff(guard?.enabled), inline: true },
        { name: 'Baseline channels', value: String(guard?.channel_snapshot?.channels?.length ?? 0), inline: true },
        { name: 'Baseline roles', value: String(guard?.snapshot?.roles?.length ?? 0), inline: true },
        { name: 'Allowlisted', value: guard?.allowlist?.length ? guard.allowlist.map((id) => `<@${id}>`).join(' ') : 'None', inline: false },
        { name: 'Covered', value: 'Guild settings, vanity, channels/overwrites, roles, emojis, stickers, webhooks', inline: false },
        { name: 'Cannot restore', value: 'Message history, original IDs, managed roles, webhook tokens (owner is alerted)', inline: false },
      ],
      footer: guild.name,
    })],
    components: [
      new ActionRowBuilder().addComponents(
        new UserSelectMenuBuilder().setCustomId(cid(guild.id, userId, 'guard', 'allow-add'))
          .setPlaceholder('Add a user to the allowlist').setMinValues(1).setMaxValues(1),
      ),
      new ActionRowBuilder().addComponents(
        new UserSelectMenuBuilder().setCustomId(cid(guild.id, userId, 'guard', 'allow-remove'))
          .setPlaceholder('Remove a user from the allowlist').setMinValues(1).setMaxValues(1),
      ),
      new ActionRowBuilder().addComponents(
        btn(guild.id, userId, 'guard', 'setup', guard?.enabled ? 'Refresh baseline' : 'Set up guard', ButtonStyle.Primary),
        btn(guild.id, userId, 'guard', 'disable', 'Disable guard', ButtonStyle.Danger),
      ),
      backRow(guild.id, userId, 'guard'),
    ],
  };
}

function iconView(client, guild, userId) {
  const config = iconConfig(guild.id);
  return {
    embeds: [iconStatusEmbed(client, guild)],
    components: [
      new ActionRowBuilder().addComponents(
        btn(guild.id, userId, 'icon', config.enabled ? 'stop' : 'start', config.enabled ? 'Stop cycling' : 'Start cycling', ButtonStyle.Primary),
        btn(guild.id, userId, 'icon', 'next', 'Next icon now'),
        btn(guild.id, userId, 'icon', 'interval', 'Set interval'),
        btn(guild.id, userId, 'icon', 'clear', 'Clear icons', ButtonStyle.Danger),
      ),
      new ActionRowBuilder().addComponents(
        btn(guild.id, userId, 'icon', 'add-help', 'How to add icons'),
      ),
      backRow(guild.id, userId, 'icon'),
    ],
  };
}

const VIEWS = { home: homeView, tag: tagView, rep: repView, voice: voiceView, guard: guardView, icon: iconView };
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
  await interaction.reply({ ...view, ephemeral: true });
  const message = await interaction.fetchReply().catch(() => null);
  if (message) {
    setTimeout(() => {
      message.edit({ components: disableComponents(view.components) }).catch(() => {});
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
  const { category, action } = parsed;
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

  if (action === 'back') return show('home');
  if (category === 'home' && action === 'category') return show(interaction.values[0]);

  if (category === 'tag') {
    const config = getTagConfig(guild.id) ?? upsertTagConfig(guild.id, {});
    if (action === 'role') upsertTagConfig(guild.id, { reward_role_id: interaction.values[0] ?? null });
    else if (action === 'channel') upsertTagConfig(guild.id, { log_channel_id: interaction.values[0] ?? null });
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
      await interaction.update({
        embeds: [makeEmbed(client, {
          title: 'Clear all saved icons?', description: 'This deletes every saved icon image/GIF. The current server icon stays.',
          accent: colors.warning, footer: guild.name,
        })],
        components: [new ActionRowBuilder().addComponents(
          btn(guild.id, userId, 'icon', 'clear-confirm', 'Confirm clear', ButtonStyle.Danger),
          btn(guild.id, userId, 'icon', 'back', 'Cancel'),
        )],
      });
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
  const { category, action } = parsed;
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
