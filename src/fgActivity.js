import { createHash } from 'node:crypto';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits,
} from 'discord.js';
import {
  fgAggregateDrift, getFgActivityByDedupe, getFgMain, getGuildSetting,
  insertFgActivityAggregated, listActiveVoiceSessions, listFgDaily,
  listPersonalRoles, pruneFgActivity, pruneVoiceIntervals, rebuildFgDaily,
  setGuildSetting,
} from './database.js';
import { LEADERBOARD_DIVIDER, bleedEmbed, personLabel } from './bleed.js';
import { logEvent } from './logs.js';

// FG activity suite ported from jonahxk8/guard, improved:
// - voice reuses sniper4L's existing voice-session tracker instead of
//   a second tracker; everything human counts (AFK/muted/deafened/solo
//   included, per Jiah), checkpoint-credited to the crew held while
//   earning it so long sessions and role changes stay accurate;
// - message counting counts everything human (spam included, per
//   Jiah): only bots and duplicate gateway events are excluded;
//   counts only, content never stored. Optional cooldown/length/
//   repeat/channel exclusions exist in config but default to ALLOW;
// - daily/weekly/monthly windows use a configurable timezone (default
//   Pacific, matching Top 10 VC) instead of hard UTC;
// - board refresh edits only when content changed, backs off on rate
//   limits, and recovers from a deleted board message/channel;
// - activity credits the member's main FG role and is keyed by crew
//   owner, so renames/owner display changes never lose history.

export const FG_TIMEFRAMES = Object.freeze(['daily', 'weekly', 'monthly']);
// Leaderboard pages: rolling last-N-calendar-days windows in the
// configured timezone. daily/weekly/monthly are aliases for 1/7/30.
export const FG_PAGES = Object.freeze([1, 7, 14, 30]);
export const PAGE_ALIASES = Object.freeze({ daily: 1, weekly: 7, monthly: 30 });
export function parsePageDays(value, fallback = 7) {
  if (value === null || value === undefined || value === '') return fallback;
  const text = String(value).trim().toLowerCase();
  if (PAGE_ALIASES[text]) return PAGE_ALIASES[text];
  const match = /^(1|7|14|30)d?$/.exec(text);
  return match ? Number(match[1]) : null;
}
export const DEFAULT_RANK_BADGES = Object.freeze(
  ['🥇', '🥈', '🥉', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'],
);
export const FG_VC_TOP = 7;
const BOARD_REFRESH_MS = 30_000;
const VC_ROTATE_MS = 7 * 24 * 60 * 60 * 1000;

export function fgSettings(guildId) {
  const saved = getGuildSetting(guildId, 'fg', null) ?? {};
  const board = saved.board ?? {};
  const vc = saved.vc ?? {};
  const antispam = saved.antispam ?? {};
  return {
    timezone: validTimezone(saved.timezone) ? saved.timezone : 'America/Los_Angeles',
    leaderboardEnabled: saved.leaderboardEnabled !== false,
    vcPermQualifies: saved.vcPermQualifies !== false,
    antispam: {
      cooldownSeconds: clampInt(antispam.cooldownSeconds, 0, 0, 3600),
      minLength: clampInt(antispam.minLength, 0, 0, 200),
      repeatWindowSeconds: clampInt(antispam.repeatWindowSeconds, 0, 0, 3600),
      excludedChannels: Array.isArray(antispam.excludedChannels) ? antispam.excludedChannels : [],
      excludedCategories: Array.isArray(antispam.excludedCategories) ? antispam.excludedCategories : [],
    },
    board: {
      enabled: Boolean(board.enabled),
      channelId: board.channelId ?? null,
      messageId: board.messageId ?? null,
      timeframe: parsePageDays(board.timeframe, 7),
      emotes: Array.isArray(board.emotes) ? board.emotes.slice(0, 10) : [],
      lastHash: board.lastHash ?? null,
      backoffUntil: board.backoffUntil ?? null,
      failures: clampInt(board.failures, 0, 0, 100),
    },
    vc: {
      enabled: Boolean(vc.enabled),
      categoryId: vc.categoryId ?? null,
      lastRotationAt: vc.lastRotationAt ?? null,
      channels: (vc.channels && typeof vc.channels === 'object') ? vc.channels : {},
    },
  };
}

export function setFgSettings(guildId, patch) {
  const current = fgSettings(guildId);
  const next = {
    ...current, ...patch,
    antispam: { ...current.antispam, ...(patch.antispam ?? {}) },
    board: { ...current.board, ...(patch.board ?? {}) },
    vc: { ...current.vc, ...(patch.vc ?? {}) },
  };
  setGuildSetting(guildId, 'fg', next);
  return fgSettings(guildId);
}

function clampInt(value, fallback, min, max) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function validTimezone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

// --- Timezone windows ---
const WEEKDAY_NUMBER = Object.freeze({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 });

export function localParts(date, timeZone) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return {
    year: Number(values.year), month: Number(values.month),
    day: Number(values.day), weekday: WEEKDAY_NUMBER[values.weekday],
  };
}

function shiftDate({ year, month, day }, amount) {
  const date = new Date(Date.UTC(year, month - 1, day + amount));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

export function zonedMidnight(parts, timeZone) {
  const target = Date.UTC(parts.year, parts.month - 1, parts.day);
  let guess = target;
  for (let attempt = 0; attempt < 4; attempt++) {
    const values = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(guess)).map((part) => [part.type, part.value]));
    const represented = Date.UTC(
      Number(values.year), Number(values.month) - 1, Number(values.day),
      Number(values.hour), Number(values.minute), Number(values.second),
    );
    guess += target - represented;
  }
  return guess;
}

// Current (in-progress) window for a timeframe in the given timezone:
// daily = today, weekly = Monday..today, monthly = 1st..today.
export function fgWindow(timeframe, now = Date.now(), timeZone = 'America/Los_Angeles') {
  const today = localParts(new Date(now), timeZone);
  let startParts = today;
  let endParts = shiftDate(today, 1);
  if (timeframe === 'weekly') {
    startParts = shiftDate(today, -((today.weekday + 6) % 7));
    endParts = shiftDate(startParts, 7);
  } else if (timeframe === 'monthly') {
    startParts = { year: today.year, month: today.month, day: 1 };
    endParts = today.month === 12
      ? { year: today.year + 1, month: 1, day: 1 }
      : { year: today.year, month: today.month + 1, day: 1 };
  }
  return {
    timeframe,
    start: zonedMidnight(startParts, timeZone),
    end: zonedMidnight(endParts, timeZone),
  };
}

// Rolling page window: last `days` calendar days in the timezone,
// today included, ending now.
export function pageWindow(days, now = Date.now(), timeZone = 'America/Los_Angeles') {
  const today = localParts(new Date(now), timeZone);
  const startParts = shiftDate(today, -(days - 1));
  return { days, start: zonedMidnight(startParts, timeZone), end: now + 1 };
}

export function dayKeyFor(at, timeZone = 'America/Los_Angeles') {
  const parts = localParts(new Date(at), timeZone);
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

function recordActivity(guildId, event) {
  const { timezone } = fgSettings(guildId);
  return insertFgActivityAggregated(
    { guildId, at: Date.now(), ...event },
    dayKeyFor(event.at ?? Date.now(), timezone),
  );
}

export function pageButtons(prefix, userId, currentDays) {
  return new ActionRowBuilder().addComponents(FG_PAGES.map((days) =>
    new ButtonBuilder()
      .setCustomId(`${prefix}:${userId}:${days}`)
      .setLabel(`${days}d`)
      .setStyle(days === currentDays ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(days === currentDays)));
}

// --- Main-role crediting ---
// heldOwnerIds: owners whose FG role the member currently holds.
// Main wins when held, else own role, else lowest held role owner id.
export function resolveCreditOwner({ mainOwnerId = null, ownOwnerId = null, heldOwnerIds = [] } = {}) {
  const held = [...new Set(heldOwnerIds.filter(Boolean))];
  if (!held.length) return null;
  if (mainOwnerId && held.includes(mainOwnerId)) return mainOwnerId;
  if (ownOwnerId && held.includes(ownOwnerId)) return ownOwnerId;
  return held.sort()[0];
}

export function heldFgOwners(guild, member) {
  const roleIds = member?.roles?.cache;
  if (!roleIds) return [];
  return listPersonalRoles(guild.id)
    .filter((row) => row.role_id && row.active && roleIds.has(row.role_id))
    .map((row) => row.user_id);
}

export function creditOwnerFor(guild, member) {
  const held = heldFgOwners(guild, member);
  const own = listPersonalRoles(guild.id)
    .find((row) => row.user_id === member.id && row.role_id && held.includes(row.user_id));
  return resolveCreditOwner({
    mainOwnerId: getFgMain(guild.id, member.id),
    ownOwnerId: own ? member.id : null,
    heldOwnerIds: held,
  });
}

function crewRole(guild, ownerId) {
  const row = listPersonalRoles(guild.id).find((r) => r.user_id === ownerId);
  const role = row?.role_id ? guild.roles.cache.get(row.role_id) : null;
  return { row, role, name: role?.name ?? row?.name ?? 'FG role' };
}

// --- Message counting (anti-spam) ---
const recentCounted = new Map(); // guild:user -> { at, hash } (memory only)

export function messageCountDecision({
  content, isBot, inGuild, hasFgRole, lastAt = null, lastHash = null,
  now = Date.now(), cooldownSeconds = 0, minLength = 0, repeatWindowSeconds = 0,
  channelId = null, categoryId = null, excludedChannels = [], excludedCategories = [],
} = {}) {
  if (!inGuild) return { count: false, reason: 'dm' };
  if (channelId && excludedChannels.includes(channelId)) return { count: false, reason: 'excluded-channel' };
  if (categoryId && excludedCategories.includes(categoryId)) return { count: false, reason: 'excluded-category' };
  if (isBot) return { count: false, reason: 'bot' };
  if (!hasFgRole) return { count: false, reason: 'no-fg-role' };
  const text = String(content ?? '').trim();
  if (text.length < minLength) return { count: false, reason: 'too-short' };
  if (lastAt && cooldownSeconds > 0 && now - lastAt < cooldownSeconds * 1000) {
    return { count: false, reason: 'cooldown' };
  }
  const hash = createHash('sha256').update(text.toLowerCase()).digest('hex').slice(0, 16);
  if (lastHash === hash && lastAt && repeatWindowSeconds > 0
    && now - lastAt < repeatWindowSeconds * 1000) {
    return { count: false, reason: 'repeated' };
  }
  return { count: true, hash };
}

export function handleFgMessage(message) {
  const guild = message.guild;
  if (!guild || message.author?.bot || !message.member) return false;
  const settings = fgSettings(guild.id);
  if (!settings.leaderboardEnabled) return false;
  const ownerId = creditOwnerFor(guild, message.member);
  const key = `${guild.id}:${message.author.id}`;
  const last = recentCounted.get(key) ?? {};
  const decision = messageCountDecision({
    content: message.content, isBot: false, inGuild: true,
    hasFgRole: Boolean(ownerId), lastAt: last.at ?? null, lastHash: last.hash ?? null,
    now: message.createdTimestamp ?? Date.now(), ...settings.antispam,
    channelId: message.channelId ?? message.channel?.id ?? null,
    categoryId: message.channel?.parentId ?? null,
  });
  if (!decision.count) return false;
  const { row, name } = crewRole(guild, ownerId);
  const inserted = recordActivity(guild.id, {
    userId: message.author.id, ownerId,
    roleId: row?.role_id ?? null, roleName: name, kind: 'message', amount: 1,
    at: message.createdTimestamp ?? Date.now(), dedupeKey: `msg:${message.id}`,
  });
  if (inserted) recentCounted.set(key, { at: message.createdTimestamp ?? Date.now(), hash: decision.hash });
  return inserted;
}

// Deleted message: decrement only if it was counted and is still
// within the 30-day correction window. Edits never recount and never
// decrement (documented): counting is decided at send time.
export function handleFgMessageDelete(message, now = Date.now()) {
  const guildId = message.guildId ?? message.guild?.id;
  if (!guildId || !message.id) return false;
  const original = getFgActivityByDedupe(`msg:${message.id}`);
  if (!original || original.kind !== 'message') return false;
  if (now - original.at > 30 * 24 * 60 * 60 * 1000) return false;
  return recordActivity(guildId, {
    userId: original.user_id, ownerId: original.owner_id,
    roleId: original.role_id, roleName: original.role_name,
    kind: 'message', amount: -1, at: original.at,
    dedupeKey: `msgdel:${message.id}`,
  });
}

// Voice credit from the session tracker, checkpointed during the
// session and flushed at close. ownerId is the crew held while the
// time was earned (stored on the session), so credit survives the
// member losing the role or leaving before disconnect. segmentKey
// identifies the cumulative credited range, making a retry after a
// crash between credit and counter-update a no-op instead of a
// double credit.
export function creditFgVoice(guild, userId, qualifiedSeconds, endedAt = Date.now(),
  { streamSeconds = 0, videoSeconds = 0, ownerId: explicitOwnerId = null, segmentKey = null } = {}) {
  const seconds = Math.floor(Number(qualifiedSeconds) || 0);
  if (!guild) return false;
  if (!fgSettings(guild.id).leaderboardEnabled) return false;
  const member = guild.members.cache.get(userId);
  if (!explicitOwnerId && (!member || member.user?.bot)) return false;
  const ownerId = explicitOwnerId ?? creditOwnerFor(guild, member);
  if (!ownerId) return false;
  const { row, name } = crewRole(guild, ownerId);
  let credited = false;
  const credit = (kind, total) => {
    // Split across timezone midnights so daily aggregates are exact
    // even for sessions crossing midnight/DST.
    let remaining = Math.floor(Number(total) || 0);
    let cursorEnd = endedAt;
    const { timezone } = fgSettings(guild.id);
    while (remaining > 0) {
      const dayStart = zonedMidnight(localParts(new Date(cursorEnd), timezone), timezone);
      const segment = Math.min(remaining, Math.max(0, Math.floor((cursorEnd - dayStart) / 1000)) || remaining);
      const at = cursorEnd - 1;
      const dedupeKey = segmentKey
        ? `${kind}:${segmentKey}:${dayKeyFor(at, timezone)}`
        : `${kind}:${guild.id}:${userId}:${endedAt}:${total}:${dayKeyFor(at, timezone)}`;
      const inserted = recordActivity(guild.id, {
        userId, ownerId, roleId: row?.role_id ?? null, roleName: name,
        kind, amount: segment, at, dedupeKey,
      });
      // Already-present segment (crash retry) counts as credited.
      credited = inserted || Boolean(getFgActivityByDedupe(dedupeKey)) || credited;
      remaining -= segment;
      cursorEnd = dayStart;
      if (segment <= 0) break;
    }
  };
  if (seconds > 0) credit('voice', seconds);
  if (streamSeconds > 0) credit('stream', streamSeconds);
  if (videoSeconds > 0) credit('video', videoSeconds);
  return credited;
}

// --- Scoring ---
export function scoreActivity(rows) {
  const crews = new Map();
  for (const row of rows) {
    const crew = crews.get(row.owner_id) ?? {
      ownerId: row.owner_id, roleId: row.role_id ?? null,
      roleName: row.role_name ?? null, messages: 0, voiceSeconds: 0, members: new Map(),
    };
    if (row.role_id) crew.roleId = row.role_id;
    if (row.role_name) crew.roleName = row.role_name;
    const member = crew.members.get(row.user_id) ?? { userId: row.user_id, messages: 0, voiceSeconds: 0 };
    if (row.kind === 'message') { crew.messages += row.amount; member.messages += row.amount; }
    else if (row.kind === 'voice') { crew.voiceSeconds += row.amount; member.voiceSeconds += row.amount; }
    crew.members.set(row.user_id, member);
    crews.set(row.owner_id, crew);
  }
  for (const crew of crews.values()) {
    crew.score = crew.messages + 2 * (crew.voiceSeconds / 60);
    for (const member of crew.members.values()) {
      member.score = member.messages + 2 * (member.voiceSeconds / 60);
    }
  }
  return [...crews.values()].sort((a, b) => b.score - a.score
    || b.messages - a.messages || a.ownerId.localeCompare(b.ownerId));
}

function openVoiceRows(guild, start, end, now = Date.now()) {
  // Provisional credit for the un-checkpointed remainder of open
  // sessions, clamped to the window overlap so a session started
  // before the window cannot leak pre-window time into e.g. the 1d
  // page. Checkpointed seconds already sit in daily aggregates.
  const rows = [];
  for (const session of listActiveVoiceSessions(guild.id)) {
    let seconds = Math.max(0,
      (session.fg_qualified_seconds ?? 0) - (session.fg_credited_seconds ?? 0));
    if (session.fg_qualified && session.fg_checked_at) {
      seconds += Math.max(0, Math.floor((now - session.fg_checked_at) / 1000));
    }
    const overlapSeconds = Math.max(0, Math.floor(
      (Math.min(now, end) - Math.max(session.started_at, start)) / 1000));
    seconds = Math.min(seconds, overlapSeconds);
    if (seconds <= 0) continue;
    const member = guild.members.cache.get(session.user_id);
    const ownerId = session.fg_owner_id
      ?? (member ? creditOwnerFor(guild, member) : null);
    if (!ownerId) continue;
    const { row, name } = crewRole(guild, ownerId);
    rows.push({
      user_id: session.user_id, owner_id: ownerId, role_id: row?.role_id ?? null,
      role_name: name, kind: 'voice', amount: seconds,
      at: Math.min(now, end - 1),
    });
  }
  return rows.filter((r) => r.at >= start && r.at < end);
}

function dailyRows(guild, fromDayKey, toDayKey) {
  return listFgDaily(guild.id, fromDayKey, toDayKey).map((row) => {
    const { row: crew, name } = crewRole(guild, row.owner_id);
    return { ...row, role_id: crew?.role_id ?? null, role_name: name };
  });
}

export function leaderboard(guild, page = 7, now = Date.now()) {
  const settings = fgSettings(guild.id);
  const days = parsePageDays(page, 7);
  const window = pageWindow(days, now, settings.timezone);
  const rows = [
    ...dailyRows(guild, dayKeyFor(window.start, settings.timezone),
      dayKeyFor(now, settings.timezone)),
    ...openVoiceRows(guild, window.start, window.end, now),
  ];
  return { window, days, crews: scoreActivity(rows).slice(0, 10), settings };
}

export function crewScoresSince(guild, start, now = Date.now()) {
  const { timezone } = fgSettings(guild.id);
  const rows = [
    ...dailyRows(guild, dayKeyFor(start, timezone), dayKeyFor(now, timezone)),
    ...openVoiceRows(guild, start, now + 1, now),
  ];
  return scoreActivity(rows);
}

export function memberActivity(guild, userId, days, now = Date.now()) {
  const { timezone } = fgSettings(guild.id);
  const window = pageWindow(days, now, timezone);
  const rows = [
    ...dailyRows(guild, dayKeyFor(window.start, timezone), dayKeyFor(now, timezone)),
    ...openVoiceRows(guild, window.start, window.end, now),
  ].filter((r) => r.user_id === userId);
  // Stream/video are tracked separately and never inflate voice time.
  const totals = rows.reduce((acc, r) => {
    if (r.kind === 'message') acc.messages += r.amount;
    else if (r.kind === 'voice') acc.voiceSeconds += r.amount;
    else if (r.kind === 'stream') acc.streamSeconds += r.amount;
    else if (r.kind === 'video') acc.videoSeconds += r.amount;
    return acc;
  }, { messages: 0, voiceSeconds: 0, streamSeconds: 0, videoSeconds: 0 });
  return totals;
}

export function memberCrewRank(guild, userId, ownerId, now = Date.now()) {
  if (!ownerId) return null;
  const crews = crewScoresSince(guild, 0, now);
  const crew = crews.find((c) => c.ownerId === ownerId);
  if (!crew) return null;
  const members = [...crew.members.values()]
    .sort((a, b) => b.score - a.score || a.userId.localeCompare(b.userId));
  const index = members.findIndex((m) => m.userId === userId);
  return index === -1 ? null : index + 1;
}

export function trackingHealth(guild, now = Date.now()) {
  const { timezone } = fgSettings(guild.id);
  const sessions = listActiveVoiceSessions(guild.id);
  const staleSessions = sessions
    .filter((s) => now - (s.last_seen_at ?? s.started_at) > 5 * 60_000).length;
  const orphanSessions = guild.channels?.cache?.size
    ? sessions.filter((s) => !guild.channels.cache.has(s.channel_id)).length
    : 0;
  return {
    staleSessions, orphanSessions,
    drift: fgAggregateDrift(guild.id, (at) => dayKeyFor(at, timezone)),
  };
}

export function repairTracking(guild) {
  const { timezone } = fgSettings(guild.id);
  const events = rebuildFgDaily(guild.id, (at) => dayKeyFor(at, timezone));
  return { events, drift: fgAggregateDrift(guild.id, (at) => dayKeyFor(at, timezone)) };
}

export function compactTracking(now = Date.now()) {
  const retentionMs = 400 * 24 * 60 * 60 * 1000;
  return {
    events: pruneFgActivity(retentionMs, now),
    intervals: pruneVoiceIntervals(retentionMs, now),
  };
}

// --- Board rendering (Bleed style) ---
export function formatVoiceHours(seconds) {
  const hours = Math.round((seconds / 3600) * 10) / 10;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)}h`;
}

export function rankBadges(emotes = []) {
  return DEFAULT_RANK_BADGES.map((badge, i) => emotes[i] || badge);
}

export function leaderboardRows(guild, crews, emotes = []) {
  const badges = rankBadges(emotes);
  return crews.slice(0, 10).map((crew, i) => {
    const { role } = crewRole(guild, crew.ownerId);
    const roleText = role ? `<@&${role.id}>` : `**${crew.roleName ?? 'FG role'}**`;
    return `${badges[i]} ${roleText} - **${crew.messages.toLocaleString('en-US')}** ${crew.messages === 1 ? 'msg' : 'msgs'} · **${formatVoiceHours(crew.voiceSeconds)}**`;
  });
}

export function leaderboardFooter(days) {
  return days === 1 ? 'Last 1 day' : `Last ${days} days`;
}

// Guard board embed: title "FG Leaderboard", thin divider, ranked
// rows, plain-text window footer. Empty boards say "No activity yet."
export function leaderboardEmbed(client, guild, page = 7, now = Date.now()) {
  const { crews, settings, days } = leaderboard(guild, page, now);
  const rows = leaderboardRows(guild, crews, settings.board.emotes);
  return bleedEmbed(client, {
    title: 'FG Leaderboard',
    summary: rows.length ? `${LEADERBOARD_DIVIDER}\n${rows.join('\n')}` : 'No activity yet.',
    footerText: leaderboardFooter(days),
  });
}

export function leaderboardText(guild, page, crews, emotes = []) {
  const days = parsePageDays(page, 7);
  const rows = leaderboardRows(guild, crews, emotes);
  return `FG Leaderboard|${days}|${rows.join('\n')}`;
}

export function boardHash(text) {
  return createHash('sha256').update(text).digest('hex');
}

// Pure refresh decision: skip when unchanged or backing off.
export function boardRefreshDecision({ enabled, hash, lastHash, backoffUntil, now = Date.now() }) {
  if (!enabled) return { action: 'skip', reason: 'disabled' };
  if (backoffUntil && now < backoffUntil) return { action: 'skip', reason: 'backoff' };
  if (hash && hash === lastHash) return { action: 'skip', reason: 'unchanged' };
  return { action: 'edit' };
}

export async function refreshFgBoard(client, guild, { force = false } = {}) {
  const settings = fgSettings(guild.id);
  const board = settings.board;
  if (!board.enabled || !board.channelId) return { action: 'skip' };
  const { crews } = leaderboard(guild, board.timeframe);
  const text = leaderboardText(guild, board.timeframe, crews, board.emotes);
  const hash = boardHash(text);
  const embed = leaderboardEmbed(client, guild, board.timeframe);
  const decision = force ? { action: 'edit' } : boardRefreshDecision({
    enabled: true, hash, lastHash: board.lastHash, backoffUntil: board.backoffUntil,
  });
  if (decision.action === 'skip') return decision;
  const payload = { embeds: [embed], allowedMentions: { parse: [] } };
  try {
    const channel = await guild.channels.fetch(board.channelId).catch(() => null);
    if (!channel?.isTextBased()) throw Object.assign(new Error('board channel gone'), { code: 'CHANNEL_GONE' });
    let message = board.messageId
      ? await channel.messages.fetch(board.messageId).catch(() => null) : null;
    if (message) await message.edit(payload);
    else {
      message = await channel.send(payload);
      logEvent(client, guild, 'roles', {
        title: 'FG board reposted', action: 'fg-board-repost',
        summary: `The FG leaderboard board was reposted in <#${channel.id}> in **${guild.name}** (the old message was gone).`,
      });
    }
    setFgSettings(guild.id, {
      board: { messageId: message.id, lastHash: hash, failures: 0, backoffUntil: null },
    });
    return { action: 'edited', messageId: message.id };
  } catch (error) {
    const failures = board.failures + 1;
    const retryAfter = Number(error?.retryAfter ?? error?.rawError?.retry_after ?? 0);
    const backoffMs = retryAfter > 0
      ? retryAfter * 1000
      : Math.min(30 * 60_000, 30_000 * 2 ** Math.min(failures, 6));
    // Channel deleted / no access repeatedly: clean-disable + log.
    const gone = error?.code === 'CHANNEL_GONE' || error?.code === 10003 || error?.code === 50001;
    if (gone && failures >= 3) {
      setFgSettings(guild.id, { board: { enabled: false, failures, backoffUntil: null } });
      logEvent(client, guild, 'roles', {
        title: 'FG board disabled', action: 'fg-board-disabled', alert: true,
        summary: `The FG leaderboard board channel is gone or unreachable in **${guild.name}**, so the board was disabled. Run /fg board setup to post it again.`,
      });
      return { action: 'disabled' };
    }
    setFgSettings(guild.id, { board: { failures, backoffUntil: Date.now() + backoffMs } });
    return { action: 'backoff', failures };
  }
}

// --- FG voice channels ---
// Pure rotation plan: top crews keep/get a channel, others lose theirs.
export function vcRotationPlan(crews, managedChannels = {}, top = FG_VC_TOP) {
  const winners = crews.slice(0, top).map((c) => c.ownerId);
  const winnerSet = new Set(winners);
  return {
    winners,
    remove: Object.keys(managedChannels).filter((ownerId) => !winnerSet.has(ownerId)),
  };
}

export function vcRotationDue(vc, now = Date.now()) {
  if (!vc.enabled) return false;
  if (!vc.lastRotationAt) return true;
  return now - vc.lastRotationAt >= VC_ROTATE_MS;
}

function vcOverwrites(guild, role) {
  const overwrites = [
    {
      id: guild.id,
      allow: [PermissionFlagsBits.ViewChannel],
      deny: [PermissionFlagsBits.Connect],
    },
    {
      id: role.id,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak],
    },
  ];
  for (const adminRole of guild.roles.cache.values()) {
    if (adminRole.id === guild.id || adminRole.id === role.id) continue;
    if (adminRole.permissions?.has(PermissionFlagsBits.Administrator)) {
      overwrites.push({
        id: adminRole.id,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
      });
    }
  }
  return overwrites;
}

export async function rotateFgVoiceChannels(client, guild, { now = Date.now() } = {}) {
  const settings = fgSettings(guild.id);
  const vc = settings.vc;
  if (!vc.enabled) return { ok: false, reason: 'disabled' };
  let category = vc.categoryId
    ? await guild.channels.fetch(vc.categoryId).catch(() => null) : null;
  if (!category || category.type !== ChannelType.GuildCategory) {
    category = await guild.channels.create({
      name: 'FG VCs', type: ChannelType.GuildCategory,
      reason: 'FG voice channels category',
    });
  }
  const crews = crewScoresSince(guild, now - VC_ROTATE_MS, now)
    .filter((crew) => crewRole(guild, crew.ownerId).role);
  const plan = vcRotationPlan(crews, vc.channels);
  const channels = { ...vc.channels };
  const changes = [];
  let failed = false;
  for (const ownerId of plan.remove) {
    const channel = await guild.channels.fetch(channels[ownerId]).catch(() => null);
    if (channel) {
      const deleted = await channel.delete('FG VC rotation: crew out of top 7')
        .then(() => true).catch(() => false);
      if (!deleted) { failed = true; continue; }
      changes.push(`removed #${channel.name}`);
    }
    delete channels[ownerId];
  }
  for (const ownerId of plan.winners) {
    const { role } = crewRole(guild, ownerId);
    if (!role) continue;
    let channel = channels[ownerId]
      ? await guild.channels.fetch(channels[ownerId]).catch(() => null) : null;
    try {
      if (!channel) {
        channel = await guild.channels.create({
          name: role.name.slice(0, 100), type: ChannelType.GuildVoice,
          parent: category.id, permissionOverwrites: vcOverwrites(guild, role),
          reason: 'FG VC rotation',
        });
        changes.push(`created #${channel.name}`);
      } else {
        if (channel.name !== role.name.slice(0, 100)) {
          await channel.setName(role.name.slice(0, 100), 'FG VC rotation: role renamed');
          changes.push(`renamed to #${role.name}`);
        }
        if (channel.parentId !== category.id) await channel.setParent(category.id);
        await channel.permissionOverwrites.set(vcOverwrites(guild, role), 'FG VC rotation');
      }
      channels[ownerId] = channel.id;
    } catch { failed = true; }
  }
  setFgSettings(guild.id, {
    vc: {
      categoryId: category.id, channels,
      // Schedule only advances on a clean rotation; failures retry hourly.
      lastRotationAt: failed ? vc.lastRotationAt : now,
    },
  });
  if (changes.length) {
    logEvent(client, guild, 'roles', {
      title: 'FG voice channels rotated', action: 'fg-vc-rotate',
      summary: `FG voice channels rotated in **${guild.name}**: ${changes.join(', ')}.`,
    });
  }
  return { ok: !failed, winners: plan.winners, changes, categoryId: category.id };
}

export async function setupFgVoiceChannels(client, guild, category = null, actor = null) {
  const settings = fgSettings(guild.id);
  const managedIds = new Set(Object.values(settings.vc.channels));
  const fgNames = new Set(listPersonalRoles(guild.id)
    .map((row) => crewRole(guild, row.user_id).name.toLowerCase()));
  const deleted = [];
  for (const channel of guild.channels.cache.values()) {
    if (channel.type !== ChannelType.GuildVoice) continue;
    if (managedIds.has(channel.id)) continue;
    if (!fgNames.has(channel.name.toLowerCase())) continue;
    const ok = await channel.delete('FG VC setup: clearing unmanaged FG-named channels')
      .then(() => true).catch(() => false);
    if (ok) deleted.push(channel.name);
  }
  setFgSettings(guild.id, {
    vc: { enabled: true, categoryId: category?.id ?? settings.vc.categoryId, lastRotationAt: null },
  });
  const result = await rotateFgVoiceChannels(client, guild);
  logEvent(client, guild, 'roles', {
    title: 'FG voice channels set up', action: 'fg-vc-setup', actor,
    summary: `${actor ? personLabel(actor) : 'An admin'} enabled weekly FG voice channels in **${guild.name}**${deleted.length ? `; deleted unmanaged channels: ${deleted.join(', ')}` : ''}.`,
  });
  return { ...result, deleted };
}

export function startFgServices(client) {
  const boardTimer = setInterval(() => {
    for (const guild of client.guilds.cache.values()) {
      refreshFgBoard(client, guild).catch((error) => {
        console.error('[fg-board]', { guildId: guild.id, error: error.message });
      });
    }
  }, BOARD_REFRESH_MS);
  boardTimer.unref();
  const vcTimer = setInterval(() => {
    for (const guild of client.guilds.cache.values()) {
      const { vc } = fgSettings(guild.id);
      if (vcRotationDue(vc)) {
        rotateFgVoiceChannels(client, guild).catch((error) => {
          console.error('[fg-vc]', { guildId: guild.id, error: error.message });
        });
      }
    }
  }, 60 * 60 * 1000);
  vcTimer.unref();
  return () => { clearInterval(boardTimer); clearInterval(vcTimer); };
}

// Custom rank emotes validation (guard rules): <=10 lines, each blank or
// exactly one emoji (custom <:name:id>/<a:name:id> or one unicode emoji).
export function parseRankEmotes(input) {
  const lines = String(input ?? '').split('\n');
  if (lines.length > 10 && lines.slice(10).some((l) => l.trim())) {
    return { error: 'At most 10 lines — one emoji per rank, 1st to 10th.' };
  }
  const emotes = [];
  for (let i = 0; i < Math.min(lines.length, 10); i++) {
    const line = lines[i].trim();
    if (!line) { emotes.push(null); continue; }
    if (/^<a?:\w{2,32}:\d{17,20}>$/.test(line)) { emotes.push(line); continue; }
    const graphemes = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(line)];
    if (graphemes.length === 1 && /\p{Extended_Pictographic}/u.test(line)) {
      emotes.push(line); continue;
    }
    return { error: `Line ${i + 1} is not exactly one emoji.` };
  }
  while (emotes.length && emotes[emotes.length - 1] === null) emotes.pop();
  return { emotes };
}
