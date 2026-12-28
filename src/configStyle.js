import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MessageFlags,
  SectionBuilder, SeparatorBuilder, StringSelectMenuBuilder, TextDisplayBuilder,
} from 'discord.js';

// Bleed Antinuke-style config panels via Components V2 (supported by the
// installed discord.js 14.29: ContainerBuilder/TextDisplayBuilder/
// SeparatorBuilder/SectionBuilder + MessageFlags.IsComponentsV2).
// Layout: dark container, icon + bold title, divider, Modules list with
// green/grey toggle indicators, full-width select, label-left/control-right
// rows with grey subtext, Back last.
// NOTE: a Components V2 message cannot carry embeds/content, and edits to
// it must stay Components V2 — panel handlers must always reply/update
// with configContainer() payloads (or a separate ephemeral message).
//
// Discord hard limits (phase 10 bug: Guard panel was 42 components and
// Discord rejected the whole update with a generic error):
//   * 40 components total per message, counting every nested component
//     (container, text displays, separators, sections, action rows,
//     buttons, selects — everything).
//   * 4000 characters of TextDisplay content across the whole message.
//   * 25 options per select; option label/description/value <= 100 chars;
//     placeholder <= 150; button label <= 80; customId <= 100.
// So: title+description share one text display, rows get NO separator
// between them (each separator + section row costs 4 components), and
// text is budgeted/trimmed here so no panel can exceed the caps no
// matter how long guild/member/role names or lists get.

export const COMPONENT_LIMIT = 40;
export const TEXT_LIMIT = 4000;
// Leave headroom under the text cap for safety.
const TEXT_BUDGET = 3900;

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

const clip = (value, max) => {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

// Count every component in a payload the way Discord does: recursively,
// including the container itself, section accessories, and row children.
export function countComponents(component) {
  if (!component || typeof component !== 'object') return 0;
  let count = 1;
  for (const child of component.components ?? []) count += countComponents(child);
  if (component.accessory) count += countComponents(component.accessory);
  return count;
}

export function payloadComponentCount(payload) {
  return (payload?.components ?? []).reduce(
    (sum, c) => sum + countComponents(typeof c?.toJSON === 'function' ? c.toJSON() : c), 0);
}

export function payloadTextChars(payload) {
  let total = 0;
  const walk = (c) => {
    if (!c || typeof c !== 'object') return;
    if (c.type === 10) total += String(c.content ?? '').length;
    for (const child of c.components ?? []) walk(child);
    if (c.accessory) walk(c.accessory);
  };
  for (const c of payload?.components ?? []) {
    walk(typeof c?.toJSON === 'function' ? c.toJSON() : c);
  }
  return total;
}

function text(content) {
  return new TextDisplayBuilder().setContent(String(content).slice(0, TEXT_LIMIT));
}

// Trim the longest text pieces (with an ellipsis) until the whole panel
// fits the text budget. Header (index 0) is trimmed last.
function budgetTexts(pieces) {
  const out = pieces.map((p) => String(p ?? ''));
  let total = out.reduce((sum, p) => sum + p.length, 0);
  while (total > TEXT_BUDGET) {
    let longest = -1;
    for (let i = 1; i < out.length; i += 1) {
      if (out[i].length > 40 && (longest === -1 || out[i].length > out[longest].length)) longest = i;
    }
    if (longest === -1) break;
    const cut = Math.min(out[longest].length - 40, total - TEXT_BUDGET);
    out[longest] = `${out[longest].slice(0, out[longest].length - cut - 1)}…`;
    total -= cut;
  }
  return out;
}

function normalizeButton(button) {
  if (!button) return button;
  const label = button.data?.label;
  if (typeof label === 'string' && label.length > 80) button.setLabel(clip(label, 80));
  return button;
}

function normalizeExtraRow(row) {
  for (const component of row.components ?? []) {
    normalizeButton(component);
    const placeholder = component.data?.placeholder;
    if (typeof placeholder === 'string' && placeholder.length > 150) {
      component.setPlaceholder(clip(placeholder, 150));
    }
  }
  return row;
}

// modules: [{name, on, subtext}]  rows: [{label, subtext, button}]
// select: {customId, placeholder, options:[{label,value,description}]}
// extraRows: ActionRowBuilder[] (role/channel/user selects etc.)
export function configContainer({
  title, icon = '⚙️', description = null, modules = [], select = null,
  rows = [], extraRows = [], footer = null, backButton = null,
} = {}) {
  const header = `## ${icon} ${title}${description ? `\n${description}` : ''}`;
  const modulesText = modules.length
    ? `**Modules**\n${modules.map((m) =>
      `${toggleGlyph(m.on)} **${m.name}**${m.subtext ? `\n-# ${m.subtext}` : ''}`).join('\n')}`
    : null;
  const rowTexts = rows.map((row) =>
    `**${row.label}**${row.subtext ? `\n-# ${row.subtext}` : ''}`);
  const footerText = footer ? `-# ${footer}` : (backButton ? '-# Back' : null);

  const pieces = [header, modulesText ?? '', ...rowTexts, footerText ?? ''];
  const budgeted = budgetTexts(pieces);
  const [headerOut, modulesOut] = budgeted;
  const rowTextsOut = budgeted.slice(2, 2 + rows.length);
  const footerOut = budgeted[budgeted.length - 1];

  const container = new ContainerBuilder();
  container.addTextDisplayComponents(text(headerOut));
  container.addSeparatorComponents(new SeparatorBuilder());
  if (modulesText) container.addTextDisplayComponents(text(modulesOut));
  if (select) {
    container.addActionRowComponents(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(clip(select.customId, 100))
        .setPlaceholder(clip(select.placeholder ?? 'Edit a module', 150))
        .addOptions((select.options ?? []).slice(0, 25).map((option) => ({
          label: clip(option.label, 100),
          value: clip(option.value, 100),
          ...(option.description ? { description: clip(option.description, 100) } : {}),
        }))),
    ));
  }
  for (const row of extraRows) container.addActionRowComponents(normalizeExtraRow(row));
  rows.forEach((row, index) => {
    if (row.button) {
      container.addSectionComponents(new SectionBuilder()
        .addTextDisplayComponents(text(rowTextsOut[index]))
        .setButtonAccessory(normalizeButton(row.button)));
    } else {
      container.addTextDisplayComponents(text(rowTextsOut[index]));
    }
  });
  if (footer || backButton) {
    container.addSeparatorComponents(new SeparatorBuilder());
    if (backButton) {
      container.addSectionComponents(new SectionBuilder()
        .addTextDisplayComponents(text(footerOut))
        .setButtonAccessory(normalizeButton(backButton)));
    } else {
      container.addTextDisplayComponents(text(footerOut));
    }
  }
  const payload = { components: [container], flags: MessageFlags.IsComponentsV2 };
  const count = payloadComponentCount(payload);
  if (count > COMPONENT_LIMIT) {
    // Should be unreachable for current panels (see phase10 tests); if a
    // future panel grows past the cap, fail loudly in logs with the panel
    // title instead of Discord's generic rejection.
    console.error('[panel-limit]', {
      panel: title, components: count, limit: COMPONENT_LIMIT,
      outcome: 'over-limit', error: `Panel "${title}" has ${count} components (Discord limit ${COMPONENT_LIMIT})`,
    });
  }
  return payload;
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
