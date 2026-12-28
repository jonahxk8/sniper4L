import { getRepConfig, getVoiceAward, isRepRoleSuspended, listActiveVoiceSessions, listRepRoleGrants, listVoiceAwards, listVoiceIntervals, startVoiceSession, heartbeatVoiceSession, closeVoiceSession, updateVoiceQualification, updateVoiceAward, deleteRepRoleGrant } from './database.js';
import { grantTop10Role, revokeTop10Role, expireRepRoleGrants } from './repRewards.js';
import { expirePersonalRoles } from './personalRoles.js';
import { bleedPayload, personLabel } from './bleed.js';
import { logEvent } from './logs.js';
import { creditFgVoice } from './fgActivity.js';

const PACIFIC = 'America/Los_Angeles';
const WEEKDAY_NUMBER = Object.freeze({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 });

function localParts(date) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: PACIFIC,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    weekday: WEEKDAY_NUMBER[values.weekday],
  };
}

function shiftDate({ year, month, day }, amount) {
  const date = new Date(Date.UTC(year, month - 1, day + amount));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function pacificMidnight(parts) {
  const target = Date.UTC(parts.year, parts.month - 1, parts.day);
  let guess = target;
  for (let attempt = 0; attempt < 4; attempt++) {
    const local = new Intl.DateTimeFormat('en-US', {
      timeZone: PACIFIC,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(guess));
    const values = Object.fromEntries(local.map((part) => [part.type, part.value]));
    const representedAsUtc = Date.UTC(
      Number(values.year),
      Number(values.month) - 1,
      Number(values.day),
      Number(values.hour),
      Number(values.minute),
      Number(values.second),
    );
    guess += target - representedAsUtc;
  }
  return guess;
}

export function getCompletedVoicePeriod(type, now = new Date()) {
  const today = localParts(now);
  if (type === 'daily') {
    const startDate = shiftDate(today, -1);
    return {
      start: pacificMidnight(startDate),
      end: pacificMidnight(today),
      key: `${startDate.year}-${String(startDate.month).padStart(2, '0')}-${String(startDate.day).padStart(2, '0')}`,
    };
  }
  if (type === 'weekly') {
    const daysSinceMonday = (today.weekday + 6) % 7;
    const thisMonday = shiftDate(today, -daysSinceMonday);
    const previousMonday = shiftDate(thisMonday, -7);
    return {
      start: pacificMidnight(previousMonday),
      end: pacificMidnight(thisMonday),
      key: `${previousMonday.year}-${String(previousMonday.month).padStart(2, '0')}-${String(previousMonday.day).padStart(2, '0')}`,
    };
  }
  throw new TypeError(`Unsupported voice award period: ${type}`);
}

export function scoreVoiceIntervals(intervals, start, end) {
  const scores = new Map();
  for (const interval of intervals) {
    const intervalStart = Number(interval.started_at);
    const intervalEnd = interval.ended_at == null ? Date.now() : Number(interval.ended_at);
    const seconds = Math.max(0, Math.floor((Math.min(end, intervalEnd) - Math.max(start, intervalStart)) / 1000));
    if (seconds > 0) scores.set(interval.user_id, (scores.get(interval.user_id) ?? 0) + seconds);
  }
  return [...scores.entries()]
    .map(([userId, seconds]) => ({ userId, seconds }))
    .sort((a, b) => b.seconds - a.seconds || a.userId.localeCompare(b.userId))
    .slice(0, 10);
}

function closeAndCredit(guild, userId, endedAt) {
  const session = closeVoiceSession(guild.id, userId, endedAt);
  if (session && (session.fg_qualified_seconds > 0
    || session.fg_stream_seconds > 0 || session.fg_video_seconds > 0)) {
    creditFgVoice(guild, userId, session.fg_qualified_seconds ?? 0, endedAt, {
      streamSeconds: session.fg_stream_seconds ?? 0,
      videoSeconds: session.fg_video_seconds ?? 0,
    });
  }
  return session;
}

// FG voice counts everything human (per Jiah): AFK channel, muted,
// deafened, and solo time all count. Only bots are excluded.
export function isFgQualifiedVoiceState(state, guild) {
  if (!state.channelId) return false;
  if (!state.member || state.member.user.bot) return false;
  return true;
}

function isCountedVoiceState(state) {
  // AFK channel time counts too (per Jiah) — Top 10 VC included.
  return Boolean(state.channelId && state.member && !state.member.user.bot);
}

export async function syncVoiceSessions(guild, now = Date.now()) {
  const currentlyActive = new Map();
  for (const state of guild.voiceStates.cache.values()) {
    if (!isCountedVoiceState(state)) continue;
    currentlyActive.set(state.id, state);
  }

  const savedSessions = listActiveVoiceSessions(guild.id);
  const savedUsers = new Set(savedSessions.map((session) => session.user_id));
  for (const session of savedSessions) {
    if (!currentlyActive.has(session.user_id)) {
      closeAndCredit(guild, session.user_id, Math.max(session.started_at, session.last_seen_at));
    }
  }
  for (const [userId, state] of currentlyActive) {
    if (!savedUsers.has(userId)) startVoiceSession(guild.id, userId, state.channelId, now);
    heartbeatVoiceSession(guild.id, userId, now);
    updateVoiceQualification(guild.id, userId, isFgQualifiedVoiceState(state, guild), now, {
      streaming: Boolean(state.streaming), video: Boolean(state.selfVideo),
    });
  }
}

export function handleVoiceStateUpdate(oldState, newState) {
  const member = newState.member ?? oldState.member;
  if (!member || member.user.bot) return;
  const guild = newState.guild;
  const oldActive = isCountedVoiceState(oldState);
  const newActive = isCountedVoiceState(newState);
  const moved = oldState.channelId !== newState.channelId;
  if (oldActive && (!newActive || moved)) closeAndCredit(guild, member.id, Date.now());
  if (newActive && (!oldActive || moved)) startVoiceSession(guild.id, member.id, newState.channelId, Date.now());
  // Mute/deafen/join/leave changes qualification for everyone in the
  // affected channels — resync now instead of waiting for the heartbeat.
  syncVoiceSessions(guild).catch(() => {});
}

async function syncTop10Role(guild) {
  const config = getRepConfig(guild.id);
  if (!config) return;
  const enabledPeriods = [
    ...(config.top10_daily_enabled ? ['daily'] : []),
    ...(config.top10_weekly_enabled ? ['weekly'] : []),
  ];
  const winners = new Set();
  for (const periodType of enabledPeriods) {
    const periodKey = getCompletedVoicePeriod(periodType).key;
    for (const award of listVoiceAwards(guild.id)) {
      if (award.period_type === periodType
        && award.period_key === periodKey
        && !isRepRoleSuspended(guild.id, award.user_id, 'top10')) {
        winners.add(award.user_id);
      }
    }
  }

  for (const grant of listRepRoleGrants(guild.id, 'top10')) {
    if (winners.has(grant.user_id)) continue;
    const member = await guild.members.fetch(grant.user_id).catch(() => null);
    if (member) {
      await revokeTop10Role(guild, member);
      logEvent(guild.client, guild, 'voice', {
        title: 'Top 10 VC removed', action: 'top10-remove', target: member,
        summary: `${personLabel(member)} no longer holds **Top 10 VC** in **${guild.name}**.`,
      });
    }
    else deleteRepRoleGrant(guild.id, grant.user_id, 'top10');
  }
  for (const userId of winners) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member || member.user.bot) continue;
    const result = await grantTop10Role(guild, member);
    if (result.added) {
      logEvent(guild.client, guild, 'voice', {
        title: 'Top 10 VC granted', action: 'top10-grant', target: member,
        summary: `${personLabel(member)} earned **${result.role.name}** in **${guild.name}**.`,
      });
      await member.send({ ...bleedPayload(guild.client, {
        title: 'Top 10 VC',
        summary: `${personLabel(member)} earned the **${result.role.name}** voice activity role in **${guild.name}**.`,
        footer: guild.name,
      }), allowedMentions: { parse: [] } }).catch(() => {});
    }
  }
}

async function processPeriod(guild, type, enabled) {
  if (!enabled) return;
  const period = getCompletedVoicePeriod(type);
  if (getVoiceAward(guild.id, type) === period.key) return;
  const intervals = listVoiceIntervals(guild.id, period.start, period.end);
  const awards = scoreVoiceIntervals(intervals, period.start, period.end);
  updateVoiceAward(guild.id, type, period.key, awards);
}

export async function refreshVoiceAwards(guild) {
  const config = getRepConfig(guild.id);
  if (!config) return;
  await processPeriod(guild, 'daily', Boolean(config.top10_daily_enabled));
  await processPeriod(guild, 'weekly', Boolean(config.top10_weekly_enabled));
  await syncTop10Role(guild);
}

function msToNextPacificMidnight(now = new Date()) {
  const today = localParts(now);
  const tomorrow = shiftDate(today, 1);
  return Math.max(1000, pacificMidnight(tomorrow) - now.getTime());
}

export function startVoiceAwardServices(client) {
  for (const guild of client.guilds.cache.values()) {
    syncVoiceSessions(guild).catch((error) => {
      console.error('[voice-session]', { guildId: guild.id, action: 'startup-sync', outcome: 'failed', error: error.message });
    });
    refreshVoiceAwards(guild).catch((error) => {
      console.error('[voice-award]', { guildId: guild.id, action: 'startup-refresh', outcome: 'failed', error: error.message });
    });
  }
  const heartbeat = setInterval(() => {
    for (const guild of client.guilds.cache.values()) {
      syncVoiceSessions(guild).catch((error) => {
        console.error('[voice-session]', { guildId: guild.id, action: 'heartbeat', outcome: 'failed', error: error.message });
      });
    }
  }, 60_000);
  heartbeat.unref();
  const expiry = setInterval(() => {
    expireRepRoleGrants(client).catch((error) => {
      console.error('[rep-role]', { action: 'expiry-sweep', outcome: 'failed', error: error.message });
    });
    expirePersonalRoles(client).catch((error) => {
      console.error('[personal-role]', { action: 'expiry-sweep', outcome: 'failed', error: error.message });
    });
  }, 60_000);
  expiry.unref();

  let midnightTimer;
  const schedule = () => {
    midnightTimer = setTimeout(async () => {
      for (const guild of client.guilds.cache.values()) {
        await refreshVoiceAwards(guild).catch((error) => {
          console.error('[voice-award]', { guildId: guild.id, action: 'midnight-refresh', outcome: 'failed', error: error.message });
        });
      }
      schedule();
    }, msToNextPacificMidnight());
    midnightTimer.unref();
  };
  schedule();
  return () => {
    clearInterval(heartbeat);
    clearInterval(expiry);
    clearTimeout(midnightTimer);
  };
}
