import {
  ContainerBuilder, MessageFlags, TextDisplayBuilder,
} from 'discord.js';
import { BotError } from './errors.js';
import { embedText, makeEmbed } from './ui.js';

// Embed style follows jonahxk8/guard (wild/embeds.ts): no color, no
// author, no footer, no timestamp, plain title, fields per item.
// bleedEmbed() is the embed edition; bleedPayload() is the Components
// V2 container edition for message sends / DMs / prefix replies (no
// accent color = no side bar). Activity boards may pass footerText /
// authorName / thumbnail — the one guard-sanctioned exception.
export const BLEED_DARK = 0x2b2d31;
// Kept for compatibility; no longer rendered.
export const DIVIDER = '';
export const LEADERBOARD_DIVIDER = '─'.repeat(24);

export function bleedDescription(summary) {
  return String(summary ?? '').trim().slice(0, 4096);
}

export function bleedText({ title, summary, fields = [], footer = null } = {}) {
  return embedText({ title, description: summary, fields, footer });
}

export function bleedEmbed(client, {
  title, summary, description, fields = [], thumbnail = null,
  footerText = null, authorName = null,
} = {}) {
  return makeEmbed(client, {
    title, description: description ?? summary, fields, thumbnail,
    footerText, authorName,
  });
}

export function bleedPayload(client, options = {}, components = []) {
  const container = new ContainerBuilder();
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent((bleedText(options) || ' ').slice(0, 4000)),
  );
  for (const row of components) container.addActionRowComponents(row);
  return { components: [container], flags: MessageFlags.IsComponentsV2 };
}
export const bleedContainer = bleedPayload;

// "Display Name (@username)" — never a raw ID alone when a name is known.
export function personLabel(person) {
  if (!person) return 'an unverified actor';
  const user = person.user ?? person;
  const display = person.displayName ?? user.globalName ?? user.username ?? null;
  const username = user.username ?? null;
  if (display && username && display !== username) return `**${display}** (@${username})`;
  if (username) return `**@${username}**`;
  if (display) return `**${display}**`;
  if (user.id ?? person.id) return `<@${user.id ?? person.id}>`;
  return 'an unverified actor';
}

export function personField(person) {
  if (!person) return 'Unverified';
  const user = person.user ?? person;
  const label = personLabel(person);
  return user.id ? `${label}\n<@${user.id}>` : label;
}

// Best-effort label for an ID: guild member, then user fetch, then mention.
export async function labelForId(client, guild, userId) {
  if (!userId) return 'an unverified actor';
  const member = guild?.members?.cache?.get(userId)
    ?? await guild?.members?.fetch(userId).catch(() => null);
  if (member) return personLabel(member);
  const user = client?.users?.cache?.get(userId)
    ?? await client?.users?.fetch(userId).catch(() => null);
  if (user) return personLabel(user);
  return `<@${userId}>`;
}

// --- Username recognition / member resolver ---
function memberNames(member) {
  const user = member.user ?? member;
  return [member.nickname, member.displayName, user.globalName, user.username, user.tag]
    .filter(Boolean).map((v) => String(v).toLowerCase());
}

// Pure matcher over an array of member-like objects.
export function matchMembers(members, query) {
  const raw = String(query ?? '').trim();
  if (!raw) return { status: 'none', matches: [] };
  const mention = /^<@!?(\d{17,20})>$/.exec(raw);
  const id = mention?.[1] ?? (/^\d{17,20}$/.test(raw) ? raw : null);
  if (id) {
    const found = members.filter((m) => (m.id ?? m.user?.id) === id);
    return found.length ? { status: 'ok', member: found[0], matches: found } : { status: 'none', matches: [] };
  }
  const needle = raw.replace(/^@/, '').toLowerCase();
  const exact = members.filter((m) => memberNames(m).includes(needle));
  if (exact.length === 1) return { status: 'ok', member: exact[0], matches: exact };
  if (exact.length > 1) return { status: 'ambiguous', matches: exact };
  const partial = members.filter((m) => memberNames(m).some((n) => n.startsWith(needle)));
  if (partial.length === 1) return { status: 'ok', member: partial[0], matches: partial };
  if (partial.length > 1) return { status: 'ambiguous', matches: partial };
  return { status: 'none', matches: [] };
}

export function disambiguationText(matches) {
  return matches.slice(0, 10)
    .map((m) => `• ${personLabel(m)} — \`${m.id ?? m.user?.id}\``).join('\n');
}

// Resolve @mention / ID / username / display name / nickname against the guild.
export async function resolveMember(guild, query, { allowBots = true } = {}) {
  const raw = String(query ?? '').trim();
  if (!raw) throw new BotError('BAD_INPUT', 'Tell me who: @mention, username, display name, or user ID.');
  let members = [...(guild.members?.cache?.values() ?? [])];
  let result = matchMembers(members, raw);
  if (result.status !== 'ok') {
    // Cache miss: fetch by ID, search by name, then a full fetch as last resort.
    const mention = /^<@!?(\d{17,20})>$/.exec(raw);
    const id = mention?.[1] ?? (/^\d{17,20}$/.test(raw) ? raw : null);
    if (id) {
      const fetched = await guild.members.fetch(id).catch(() => null);
      if (fetched) result = { status: 'ok', member: fetched, matches: [fetched] };
    } else if (guild.members.search) {
      const searched = await guild.members.search({ query: raw.replace(/^@/, ''), limit: 25 }).catch(() => null);
      if (searched?.size) {
        members = [...searched.values()];
        result = matchMembers(members, raw);
      }
    }
    if (result.status === 'none' && guild.members.fetch) {
      const all = await guild.members.fetch().catch(() => null);
      if (all?.size) result = matchMembers([...all.values()], raw);
    }
  }
  if (result.status === 'ambiguous') {
    throw new BotError('AMBIGUOUS',
      `More than one member matches "${raw}". Use their @mention or ID:\n${disambiguationText(result.matches)}`);
  }
  if (result.status !== 'ok') {
    throw new BotError('NOT_FOUND', `No member in this server matches "${raw}". Try their @mention, exact username, or user ID.`);
  }
  const member = result.member;
  const isBot = Boolean(member.user?.bot ?? member.bot);
  if (isBot && !allowBots) {
    throw new BotError('BAD_INPUT', `${personLabel(member)} is a bot/app. Use the trusted-bots setting for bots.`);
  }
  return member;
}
