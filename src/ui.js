import { EmbedBuilder } from 'discord.js';

export const colors = Object.freeze({
  default: 0x5865F2,
  success: 0x57F287,
  warning: 0xFEE75C,
  error: 0xED4245,
  info: 0x5865F2,
});

export function parseEmbedColor(value, fallback = colors.default) {
  if (typeof value !== 'string') return fallback;
  const match = /^#([0-9a-f]{6})$/i.exec(value.trim());
  return match ? Number.parseInt(match[1], 16) : fallback;
}

export function normalizeHex(value) {
  if (typeof value !== 'string') return null;
  const match = /^#([0-9a-f]{6})$/i.exec(value.trim());
  return match ? `#${match[1].toUpperCase()}` : null;
}

export function makeEmbed(client, { title, description, accent, fields = [], thumbnail, footer = 'Server Bot' }) {
  const embed = new EmbedBuilder()
    .setAuthor({ name: `Server Bot${client?.user?.username ? ` | ${client.user.username}` : ''}`, iconURL: client?.user?.avatarURL?.() ?? undefined })
    .setTitle(String(title).slice(0, 256))
    .setColor(accent ?? colors.default)
    .setFooter({ text: String(footer).slice(0, 2048) })
    .setTimestamp();
  if (description) embed.setDescription(String(description).slice(0, 4096));
  for (const field of fields.slice(0, 25)) {
    embed.addFields({
      name: String(field.name).slice(0, 256),
      value: String(field.value).slice(0, 1024),
      inline: field.inline ?? true,
    });
  }
  if (thumbnail) embed.setThumbnail(thumbnail);
  return embed;
}
