import { EmbedBuilder } from 'discord.js';

// Embed style source of truth: jonahxk8/guard (wild/embeds.ts).
// - No color set at all: no accent/side bar, blends into chat.
// - Plain title, no footer, no timestamp, no author, no emojis —
//   except activity boards (author/thumbnail/footer window line and
//   rank badges are the Bleed look there).
// - Description is a short intro; one field per item.
// - Small replies: description-only embed, no title.
// Page indicators go in the title, never a footer.
export const colors = Object.freeze({
  default: 0x5865F2, success: 0x57F287, warning: 0xFEE75C,
  error: 0xED4245, info: 0x5865F2,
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

// Text edition for Components V2 containers (logs/DMs/prefix): same
// content rules — bold title line, plain description, bold-label field
// lines, grey subtext only when a footer line is explicitly wanted.
export function embedText({ title, description, fields = [], footer = null } = {}) {
  const parts = [];
  const cleanTitle = String(title ?? '').replace(/^⚠️\s*/, '').trim();
  if (cleanTitle) parts.push(`**${cleanTitle.slice(0, 240)}**`);
  const body = String(description ?? '').trim();
  if (body) parts.push(body);
  for (const field of (fields ?? [])
    .filter((f) => f && f.value !== null && f.value !== undefined && String(f.value).length)
    .slice(0, 25)) {
    parts.push(`**${String(field.name).slice(0, 256)}**\n${String(field.value).slice(0, 1024)}`);
  }
  if (footer) parts.push(`-# ${String(footer).slice(0, 500)}`);
  const text = parts.join('\n\n');
  return text.length > 4000 ? `${text.slice(0, 3997)}...` : text;
}

// Guard-style embed. `footer` (legacy callers passing guild name) is
// dropped — summaries already name the server; only activity boards
// pass footerText. `accent` is accepted and ignored (no color, ever).
export function makeEmbed(client, {
  title, description, fields = [], thumbnail = null,
  footerText = null, authorName = null,
} = {}) {
  const embed = new EmbedBuilder();
  const cleanTitle = String(title ?? '').replace(/^⚠️\s*/, '').trim();
  if (cleanTitle) embed.setTitle(cleanTitle.slice(0, 256));
  const body = String(description ?? '').trim();
  if (body) embed.setDescription(body.slice(0, 4096));
  if (authorName) embed.setAuthor({ name: String(authorName).slice(0, 256) });
  if (thumbnail) embed.setThumbnail(thumbnail);
  if (footerText) embed.setFooter({ text: String(footerText).slice(0, 2048) });
  for (const field of (fields ?? [])
    .filter((f) => f && f.value !== null && f.value !== undefined && String(f.value).length)
    .slice(0, 25)) {
    embed.addFields({
      name: String(field.name).slice(0, 256),
      value: String(field.value).slice(0, 1024),
      inline: Boolean(field.inline),
    });
  }
  if (!cleanTitle && !body && !embed.data.fields?.length) embed.setDescription(' ');
  return embed;
}

// Small reply: description-only, no title (guard wildMessageEmbed).
export function messageEmbed(text) {
  return new EmbedBuilder().setDescription(String(text ?? ' ').slice(0, 4096) || ' ');
}
