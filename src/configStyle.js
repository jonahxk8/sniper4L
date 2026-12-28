import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MessageFlags,
  SectionBuilder, SeparatorBuilder, StringSelectMenuBuilder, TextDisplayBuilder,
} from 'discord.js';

// Bleed Antinuke-style config panels via Components V2 (supported by the
// installed discord.js 14.29: ContainerBuilder/TextDisplayBuilder/
// SeparatorBuilder/SectionBuilder + MessageFlags.IsComponentsV2).
// Layout: dark container, icon + bold title, divider, Modules list with
// green/grey toggle indicators, full-width select, label-left/control-right
// rows with grey subtext, dividers between groups, Back last.
// NOTE: a Components V2 message cannot carry embeds/content, and edits to
// it must stay Components V2 — panel handlers must always reply/update
// with configContainer() payloads (or a separate ephemeral message).

export const toggleGlyph = (on) => (on ? '🟢' : '⚪');

export function toggleButton(customId, on, label = null) {
  return new ButtonBuilder()
    .setCustomId(customId)
    .setLabel(label ?? (on ? 'On' : 'Off'))
    .setStyle(on ? ButtonStyle.Success : ButtonStyle.Secondary);
}
export function editButton(customId, label = 'Edit') {
  return new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(ButtonStyle.Secondary);
}
export function viewButton(customId, label = 'View') {
  return new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(ButtonStyle.Secondary);
}

function text(content) {
  return new TextDisplayBuilder().setContent(String(content).slice(0, 4000));
}

// modules: [{name, on, subtext}]  rows: [{label, subtext, button}]
// select: {customId, placeholder, options:[{label,value,description}]}
// extraRows: ActionRowBuilder[] (role/channel/user selects etc.)
export function configContainer({
  title, icon = '⚙️', description = null, modules = [], select = null,
  rows = [], extraRows = [], footer = null, backButton = null, accent = 0x2b2d31,
} = {}) {
  const container = new ContainerBuilder().setAccentColor(accent);
  container.addTextDisplayComponents(text(`## ${icon} ${title}`));
  container.addSeparatorComponents(new SeparatorBuilder());
  if (description) container.addTextDisplayComponents(text(description));
  if (modules.length) {
    const lines = modules.map((m) =>
      `${toggleGlyph(m.on)} **${m.name}**${m.subtext ? `\n-# ${m.subtext}` : ''}`);
    container.addTextDisplayComponents(text(`**Modules**\n${lines.join('\n')}`));
  }
  if (select) {
    container.addActionRowComponents(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(select.customId)
        .setPlaceholder(select.placeholder ?? 'Edit a module')
        .addOptions(select.options.slice(0, 25)),
    ));
  }
  for (const row of extraRows) container.addActionRowComponents(row);
  let first = true;
  for (const row of rows) {
    if (!first) container.addSeparatorComponents(new SeparatorBuilder());
    first = false;
    const label = `**${row.label}**${row.subtext ? `\n-# ${row.subtext}` : ''}`;
    if (row.button) {
      container.addSectionComponents(new SectionBuilder()
        .addTextDisplayComponents(text(label))
        .setButtonAccessory(row.button));
    } else {
      container.addTextDisplayComponents(text(label));
    }
  }
  if (footer || backButton) {
    container.addSeparatorComponents(new SeparatorBuilder());
    if (backButton) {
      container.addSectionComponents(new SectionBuilder()
        .addTextDisplayComponents(text(footer ? `-# ${footer}` : '-# Back'))
        .setButtonAccessory(backButton));
    } else {
      container.addTextDisplayComponents(text(`-# ${footer}`));
    }
  }
  return { components: [container], flags: MessageFlags.IsComponentsV2 };
}

// Disable every interactive component inside a V2 container payload (timeout).
export function disableContainer(payload) {
  const json = payload.components[0].toJSON();
  const walk = (components) => components.map((c) => {
    if (c.type === 2) return { ...c, disabled: true };
    if (c.type === 1) return { ...c, components: walk(c.components) };
    if (c.type === 9) return { ...c, accessory: c.accessory ? { ...c.accessory, disabled: true } : c.accessory };
    if ([3, 5, 6, 7, 8].includes(c.type)) return { ...c, disabled: true };
    return c;
  });
  return {
    components: [{ ...json, components: walk(json.components) }],
    flags: MessageFlags.IsComponentsV2,
  };
}
